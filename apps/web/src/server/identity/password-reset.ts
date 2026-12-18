import { randomUUID } from "node:crypto";
import { type Logger, userPasswordResetRequestReceivedPayloadSchema } from "@ticketarena/contracts";
import type { PrismaClient, TransactionClient } from "@ticketarena/db";
import {
  type DatabaseClock,
  nextAccountChangeSeq,
  nextResetRequestSeq,
  normalizeEmail,
  PASSWORD_RESET_REQUEST_RECEIVED,
  postgresClock,
} from "@ticketarena/identity";
import type { Locale } from "../../i18n/routing";
import {
  type AccountLimits,
  AccountLimitsUnavailableError,
  RateLimitedError,
} from "./account-limits";
import { InvalidCredentialsError } from "./accounts";
import { AuthRequiredError, TokenInvalidError } from "./email-confirmation";
import { hashPassword, verifyPassword } from "./password";
import { hashSessionToken, lockLiveSession, lockUser, revokeUserSessions } from "./user-sessions";

// 32 random bytes in base64url, as `newSessionToken` makes them.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

// The intake's transaction may wait on the address lock (ADR 0033). The wait is normally short, but
// it is not this transaction's own work, so its timeout does not rely on Prisma's 5 s default.
const INTAKE_TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;

/**
 * Runs one step of the request's limits. A refusal stays `RateLimitedError`; any other failure means
 * the limits cannot answer, and the request is refused too (fail closed): without them nothing
 * bounds the argon2 work the request may cost.
 */
async function limited<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (error instanceof RateLimitedError) {
      throw error;
    }
    throw new AccountLimitsUnavailableError({ cause: error });
  }
}

/**
 * A password change that outlived its sign-in reservation: past it the limits no longer count the
 * attempt, so neither a right nor a wrong current password gets a verdict. Nothing was written.
 */
export class PasswordChangeLapsedError extends Error {
  readonly code = "PASSWORD_CHANGE_LAPSED";

  constructor() {
    super("PASSWORD_CHANGE_LAPSED: the password change finished after its reservation");
    this.name = "PasswordChangeLapsedError";
  }
}

/** Ends every unused reset link of the user, so no earlier or leaked link can set the password. */
async function invalidateResetTokens(
  tx: TransactionClient,
  userId: string,
  now: Date,
): Promise<void> {
  await tx.passwordResetToken.updateMany({
    where: { userId, usedAt: null, invalidatedAt: null },
    data: { invalidatedAt: now },
  });
}

/**
 * Writes the user's new hash with its place in the account event sequence (ADR 0033): a reset
 * request whose place comes before it issues no link. The last step of a reset or change, under the
 * user lock and after the session rows (lock order: user row, session row, address lock), so the
 * address lock a reset request of the address waits for is held only until the writer commits. The
 * email is read under the user lock.
 */
async function stampPassword(
  tx: TransactionClient,
  userId: string,
  passwordHash: string,
): Promise<void> {
  const { email } = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    select: { email: true },
  });
  await tx.user.update({
    where: { id: userId },
    data: { passwordHash, passwordChangedSeq: await nextAccountChangeSeq(tx, email) },
  });
}

/**
 * A forgotten password's reset and a signed-in user's password change. Nothing here logs a
 * password, an email, a token, its hash or the link; log lines carry ids only.
 */
export interface PasswordService {
  /**
   * Records a reset request for the address (`user.password_reset_request_received`, one insert)
   * and nothing else: no account is looked up. The Identity service's background step (the
   * worker's consumer) issues the link afterwards when the address has an account, so the answer
   * and its timing are the same for every address and whatever that step later meets. Earlier
   * links stay usable until one of them is redeemed or the password is changed.
   */
  requestReset(email: string, locale: Locale): Promise<void>;
  /**
   * Sets the token's user's password and ends all of their sessions and every other unused reset
   * link, in one transaction, and returns the user's id; `TokenInvalidError` for any token that
   * cannot be redeemed. First counted by the address's limit: `RateLimitedError` past it,
   * `AccountLimitsUnavailableError` when it cannot answer, and then nothing else is done.
   */
  reset(token: string, password: string): Promise<string>;
  /**
   * Sets a new password when `currentPassword` is right (`InvalidCredentialsError` otherwise), ends
   * every other session of the user and every unused reset link. The session `currentToken` names
   * keeps working; `AuthRequiredError` when it has ended meanwhile. The current password is
   * checked as a sign-in of the user's email is, under the same limits (`RateLimitedError`,
   * `AccountLimitsUnavailableError`), so a stolen session cannot guess it faster than a sign-in.
   * The change commits only inside that attempt's reservation: past it, a right and a wrong
   * current password, and an ended session, alike get `PasswordChangeLapsedError` and nothing is
   * written; a current password verified only past it never costs the new password's hash.
   */
  change(
    userId: string,
    currentToken: string | undefined,
    passwords: { readonly currentPassword: string; readonly newPassword: string },
  ): Promise<void>;
}

/** The argon2id work the service does: hashing a new password and checking the current one. */
export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(passwordHash: string, password: string): Promise<boolean>;
}

const ARGON2ID: PasswordHasher = { hash: hashPassword, verify: verifyPassword };

export interface PasswordServiceConfig {
  readonly db: () => PrismaClient;
  readonly now: () => Date;
  readonly logger: Logger;
  /** The request's limits, bound to its client address. */
  readonly limits: AccountLimits;
  /** The argon2id functions; injectable so a test can observe when (and whether) they run. */
  readonly hasher?: PasswordHasher;
  /**
   * The clock a reset link's 30 minutes run on (a request's time and the redemption's expiry
   * checks): Postgres's unless a test pins it. Not `now`, so a web instance's clock skew cannot
   * lengthen or shorten a link (ADR 0033).
   */
  readonly databaseClock?: DatabaseClock | undefined;
}

export function createPasswordService({
  db,
  now,
  logger,
  limits,
  hasher = ARGON2ID,
  databaseClock = postgresClock,
}: PasswordServiceConfig): PasswordService {
  /** Settles an attempt best effort, as a sign-in does: an unsettled one lapses on its own. */
  async function settle(step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch (error) {
      logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        "password change attempt not settled; its reservation expires on its own",
      );
    }
  }

  /**
   * The change once its sign-in attempt is reserved: checks the current password, hashes the new
   * one and commits, all before `deadline` (the reservation's end) or not at all.
   */
  async function changeBefore(
    user: { readonly id: string; readonly passwordHash: string },
    currentToken: string | undefined,
    {
      currentPassword,
      newPassword,
    }: { readonly currentPassword: string; readonly newPassword: string },
    deadline: Date,
  ): Promise<void> {
    const right = await hasher.verify(user.passwordHash, currentPassword);
    // Checked before the second argon2: a verdict reached past the reservation is withheld anyway,
    // so hashing the new password then would only spend work on a change that cannot commit.
    if (now() >= deadline) {
      throw new PasswordChangeLapsedError();
    }
    if (!right) {
      throw new InvalidCredentialsError();
    }
    const passwordHash = await hasher.hash(newPassword);
    await db().$transaction(async (tx) => {
      // The current password was checked against this hash, outside the lock. A reset or another
      // change that committed meanwhile replaced it, and the password checked is then no longer
      // the current one.
      if ((await lockUser(tx, user.id)) !== user.passwordHash) {
        throw new InvalidCredentialsError();
      }
      // The browser's own session must still be live, and stay so until this commits: a
      // sign-out, a reset or a sign-out everywhere that committed first ended it, and a change
      // must never be made from an ended session. The time is read after both locks.
      const at = await lockLiveSession(tx, user.id, currentToken, now);
      if (at === undefined) {
        throw new AuthRequiredError();
      }
      await revokeUserSessions(tx, user.id, at, { keep: currentToken });
      await invalidateResetTokens(tx, user.id, at);
      await stampPassword(tx, user.id, passwordHash);
      // Checked last, inside the transaction, as a sign-in does: a change that commits did so
      // inside its reservation, and a late one rolls back every write above.
      if (now() >= deadline) {
        throw new PasswordChangeLapsedError();
      }
    });
  }

  return {
    async requestReset(email, locale) {
      // The same single insert for every address, known, unknown or malformed: the request path
      // never reads the account, so neither its answer nor its timing can tell them apart. The
      // event is the durable hand-off to the background step (ADR 0003); its address is kept only
      // as long as the outbox and the stream keep events.
      const id = randomUUID();
      const correlationId = randomUUID();
      const address = normalizeEmail(email);
      // Checked against the contract before anything is written: an event its consumer cannot parse
      // would only be dead-lettered, so the producer refuses it here instead. `requestSeq` is checked
      // once it is taken.
      userPasswordResetRequestReceivedPayloadSchema
        .omit({ requestSeq: true })
        .parse({ email: address, locale });
      // One short transaction: the address lock, the request's place and the insert. The lock waits
      // for every account writer of this address in flight, so every change with a smaller place has
      // committed before the request takes its own (ADR 0033). It is taken for every address,
      // known or not, and nothing reads the account. The wait is short: a writer takes the address
      // lock as its last step and holds it only until it commits. The timeout is generous anyway, so a
      // slow commit of a writer ahead of it does not fail the request.
      await db().$transaction(async (tx) => {
        // The request's place among registrations and password writes: the background step issues
        // a link only for an account created, and last given a password, before it.
        const requestSeq = Number(await nextResetRequestSeq(tx, address));
        // Postgres's clock, not this instance's, read after the lock: the link expires 30 minutes
        // after it, and the consumer and the redemption read the time from it too (ADR 0033).
        const occurredAt = await databaseClock(tx);
        const payload = userPasswordResetRequestReceivedPayloadSchema.parse({
          email: address,
          locale,
          requestSeq,
        });
        await tx.identityOutboxEvent.create({
          data: {
            id,
            aggregateType: "password_reset_request",
            aggregateId: id,
            eventType: PASSWORD_RESET_REQUEST_RECEIVED,
            payload: {
              id,
              type: PASSWORD_RESET_REQUEST_RECEIVED,
              version: 1,
              occurredAt: occurredAt.toISOString(),
              correlationId,
              causationId: null,
              payload,
            },
          },
        });
      }, INTAKE_TRANSACTION_OPTIONS);
      logger.info({ correlationId }, "password reset request recorded");
    },

    async reset(token, password) {
      // Before anything else: the procedure needs no sign-in, so this limit is what bounds the
      // lookups and argon2 hashes one address can make the server do.
      await limited(() => limits.beforePasswordReset());
      if (!TOKEN_SHAPE.test(token)) {
        throw new TokenInvalidError();
      }
      const tokenHash = await hashSessionToken(token);
      // A cheap read without a lock before any argon2 work: a made-up, used or expired token must
      // not cost the server a hash. It only filters; the conditional UPDATE under the user lock
      // below is still the decision. A link's expiry is its request's time plus 30 minutes, both on
      // Postgres's clock, so it is checked on that clock too.
      const found = await db().passwordResetToken.findFirst({
        where: {
          tokenHash,
          usedAt: null,
          invalidatedAt: null,
          expiresAt: { gt: await databaseClock(db()) },
        },
        select: { userId: true },
      });
      if (found === null) {
        throw new TokenInvalidError();
      }
      // Hashed before the transaction: argon2 takes a while, and the user lock is held for none of it.
      const passwordHash = await hasher.hash(password);
      await db().$transaction(async (tx) => {
        await lockUser(tx, found.userId);
        // Read after the lock: the wait for it may outlast the link, which must then be refused.
        const at = now();
        const databaseAt = await databaseClock(tx);
        // One conditional UPDATE is the whole decision. A concurrent redemption of this token, or
        // of another link of the user, waited for the user lock and invalidated or used this one
        // before committing, so it no longer matches: exactly one redemption per user wins.
        const redeemed = await tx.passwordResetToken.updateMany({
          where: {
            tokenHash,
            usedAt: null,
            invalidatedAt: null,
            expiresAt: { gt: databaseAt },
          },
          data: { usedAt: at },
        });
        if (redeemed.count === 0) {
          throw new TokenInvalidError();
        }
        await invalidateResetTokens(tx, found.userId, at);
        await revokeUserSessions(tx, found.userId, at);
        await stampPassword(tx, found.userId, passwordHash);
      });
      logger.info({ userId: found.userId }, "password reset");
      return found.userId;
    },

    async change(userId, currentToken, passwords) {
      const user = await db().user.findUnique({ where: { id: userId } });
      if (user === null) {
        throw new AuthRequiredError();
      }
      // Reserved before argon2 runs, so a refused attempt costs none, and held until the
      // transaction decided: both argon2 operations and the commit happen inside it.
      const attempt = await limited(() => limits.beforeSignIn(user.email, now()));
      try {
        await changeBefore(user, currentToken, passwords, attempt.expiresAt);
      } catch (error) {
        if (
          error instanceof InvalidCredentialsError ||
          error instanceof PasswordChangeLapsedError ||
          // An ended session found only past the reservation is lapsed too: past it no domain
          // refusal's verdict reaches the client.
          (error instanceof AuthRequiredError && now() >= attempt.expiresAt)
        ) {
          // A lapsed attempt is settled exactly as a wrong password, so neither the answer nor
          // the limits' next refusal tells a right one from a wrong one; counting it as a failure
          // errs towards the limit, never past it.
          await limited(() => attempt.failed(now()));
          // Past its reservation the limits no longer count this attempt, so its verdict is
          // withheld, or the limit would no longer bound the guesses answered.
          if (!(error instanceof InvalidCredentialsError) || now() >= attempt.expiresAt) {
            logger.info({ userId }, "password change refused: it outlived its sign-in reservation");
            throw new PasswordChangeLapsedError();
          }
          logger.info({ userId }, "password change refused: wrong current password");
          throw error;
        }
        await settle(() => attempt.release());
        throw error;
      }
      await settle(() => attempt.succeeded());
      logger.info({ userId }, "password changed");
    },
  };
}
