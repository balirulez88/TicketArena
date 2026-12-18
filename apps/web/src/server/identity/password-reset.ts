import { randomUUID } from "node:crypto";
import type { Logger } from "@ticketarena/contracts";
import type { PrismaClient, TransactionClient } from "@ticketarena/db";
import type { Locale } from "../../i18n/routing";
import {
  type AccountLimits,
  AccountLimitsUnavailableError,
  RateLimitedError,
} from "./account-limits";
import { InvalidCredentialsError, normalizeEmail } from "./accounts";
import { AuthRequiredError, TokenInvalidError } from "./email-confirmation";
import { hashPassword, verifyPassword } from "./password";
import {
  hashSessionToken,
  lockLiveSession,
  lockUser,
  newSessionToken,
  revokeUserSessions,
} from "./user-sessions";

/** A reset link works this long after it was issued (spec: password reset). */
export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;

export const PASSWORD_RESET_REQUESTED = "user.password_reset_requested";

// 32 random bytes in base64url, as `newSessionToken` makes them.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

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
 * A forgotten password's reset and a signed-in user's password change. Nothing here logs a
 * password, a token, its hash or the link; log lines carry the user id only, and a request for an
 * unknown email logs nothing that names it.
 */
export interface PasswordService {
  /**
   * Issues a reset link to the address's account, if there is one; answers the same either way,
   * also when issuing a known address's link fails (the failure is logged). Earlier links stay
   * usable until one of them is redeemed or the password is changed.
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
}

export function createPasswordService({
  db,
  now,
  logger,
  limits,
  hasher = ARGON2ID,
}: PasswordServiceConfig): PasswordService {
  /** The user's new reset link and the mail's outbox event, in one transaction. */
  async function issueResetLink(
    user: { readonly id: string; readonly email: string },
    locale: Locale,
  ): Promise<void> {
    await db().$transaction(async (tx) => {
      await lockUser(tx, user.id);
      const at = now();
      const token = newSessionToken();
      await tx.passwordResetToken.create({
        data: {
          id: randomUUID(),
          userId: user.id,
          tokenHash: await hashSessionToken(token),
          createdAt: at,
          expiresAt: new Date(at.getTime() + PASSWORD_RESET_TTL_MS),
        },
      });
      // Same transaction as the token (ADR 0003): a mail is requested exactly when its link
      // exists. The raw token leaves only inside the event.
      const id = randomUUID();
      await tx.identityOutboxEvent.create({
        data: {
          id,
          aggregateType: "user",
          aggregateId: user.id,
          eventType: PASSWORD_RESET_REQUESTED,
          payload: {
            id,
            type: PASSWORD_RESET_REQUESTED,
            version: 1,
            occurredAt: at.toISOString(),
            correlationId: randomUUID(),
            causationId: null,
            payload: {
              userId: user.id,
              email: user.email,
              link: `/${locale}/reset-password?token=${token}`,
            },
          },
        },
      });
    });
  }

  /**
   * Whether `password` is the user's current one, counted as a sign-in attempt of their email.
   * The attempt is reserved before argon2 runs, so a refused one costs none.
   */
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

  async function checkCurrentPassword(
    user: { readonly id: string; readonly email: string; readonly passwordHash: string },
    password: string,
  ): Promise<void> {
    const attempt = await limited(() => limits.beforeSignIn(user.email, now()));
    let right: boolean;
    try {
      right = await hasher.verify(user.passwordHash, password);
    } catch (error) {
      await settle(() => attempt.release());
      throw error;
    }
    if (right) {
      await settle(() => attempt.succeeded());
      return;
    }
    await limited(() => attempt.failed(now()));
    // As for a sign-in: past its reservation the limits no longer count this attempt, so its
    // verdict is withheld, or the limit would no longer bound the guesses answered.
    if (now() >= attempt.expiresAt) {
      throw new AccountLimitsUnavailableError({
        cause: new Error("the password check outlived its reservation"),
      });
    }
    logger.info({ userId: user.id }, "password change refused: wrong current password");
    throw new InvalidCredentialsError();
  }

  return {
    async requestReset(email, locale) {
      const user = await db().user.findUnique({ where: { email: normalizeEmail(email) } });
      if (user === null) {
        return;
      }
      try {
        await issueResetLink(user, locale);
      } catch (error) {
        // Answered as for an unknown address: an error only a known address can meet would tell
        // the two apart. Logged with the user id only, never the address, the token or the link.
        logger.error(
          { userId: user.id, err: error instanceof Error ? error.name : "unknown" },
          "password reset link not issued",
        );
        return;
      }
      logger.info({ userId: user.id }, "password reset link issued");
    },

    async reset(token, password) {
      // Before anything else: the procedure needs no sign-in, so this limit is what bounds the
      // lookups and argon2 hashes one address can make the server do.
      await limited(() => limits.beforePasswordReset(now()));
      if (!TOKEN_SHAPE.test(token)) {
        throw new TokenInvalidError();
      }
      const tokenHash = await hashSessionToken(token);
      // A cheap read without a lock before any argon2 work: a made-up, used or expired token must
      // not cost the server a hash. It only filters; the conditional UPDATE under the user lock
      // below is still the decision.
      const found = await db().passwordResetToken.findFirst({
        where: { tokenHash, usedAt: null, invalidatedAt: null, expiresAt: { gt: now() } },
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
        // One conditional UPDATE is the whole decision. A concurrent redemption of this token, or
        // of another link of the user, waited for the user lock and invalidated or used this one
        // before committing, so it no longer matches: exactly one redemption per user wins.
        const redeemed = await tx.passwordResetToken.updateMany({
          where: {
            tokenHash,
            usedAt: null,
            invalidatedAt: null,
            expiresAt: { gt: at },
          },
          data: { usedAt: at },
        });
        if (redeemed.count === 0) {
          throw new TokenInvalidError();
        }
        await invalidateResetTokens(tx, found.userId, at);
        await tx.user.update({ where: { id: found.userId }, data: { passwordHash } });
        await revokeUserSessions(tx, found.userId, at);
      });
      logger.info({ userId: found.userId }, "password reset");
      return found.userId;
    },

    async change(userId, currentToken, { currentPassword, newPassword }) {
      const user = await db().user.findUnique({ where: { id: userId } });
      if (user === null) {
        throw new AuthRequiredError();
      }
      await checkCurrentPassword(user, currentPassword);
      const passwordHash = await hasher.hash(newPassword);
      await db().$transaction(async (tx) => {
        // The current password was checked against this hash, outside the lock. A reset or another
        // change that committed meanwhile replaced it, and the password checked is then no longer
        // the current one.
        if ((await lockUser(tx, userId)) !== user.passwordHash) {
          throw new InvalidCredentialsError();
        }
        const at = now();
        // The browser's own session must still be live, and stay so until this commits: a
        // sign-out, a reset or a sign-out everywhere that committed first ended it, and a change
        // must never be made from an ended session.
        if (!(await lockLiveSession(tx, userId, currentToken, at))) {
          throw new AuthRequiredError();
        }
        await revokeUserSessions(tx, userId, at, { keep: currentToken });
        await invalidateResetTokens(tx, userId, at);
        await tx.user.update({ where: { id: userId }, data: { passwordHash } });
      });
      logger.info({ userId }, "password changed");
    },
  };
}
