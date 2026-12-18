import type { Logger } from "@ticketarena/contracts";
import type { PrismaClient } from "@ticketarena/db";
import { nextAccountChangeSeq, normalizeEmail } from "@ticketarena/identity";
import type { Locale } from "../../i18n/routing";
import { AuthRequiredError, issueConfirmation } from "./email-confirmation";
import { hashPassword, verifyPassword } from "./password";
import {
  createSession,
  type IssuedSession,
  lockLiveSession,
  lockUser,
  revokeSession,
  revokeUserSessions,
  sessionOwner,
} from "./user-sessions";

/**
 * Registration with an address that already has an account. Saying so is the accepted account
 * enumeration trade-off (spec "Rate limits"); the message never names the address.
 */
export class EmailTakenError extends Error {
  readonly code = "EMAIL_TAKEN";

  constructor() {
    super("EMAIL_TAKEN: an account with this email already exists");
    this.name = "EmailTakenError";
  }
}

/** One answer for an unknown email and a wrong password, so neither tells the other apart. */
export class InvalidCredentialsError extends Error {
  readonly code = "INVALID_CREDENTIALS";

  constructor() {
    super("INVALID_CREDENTIALS: wrong email or password");
    this.name = "InvalidCredentialsError";
  }
}

/**
 * A sign-in whose password was right but whose deadline passed before its session was committed.
 * Nothing was written: the presented session is still live and no new one exists.
 */
export class SignInLapsedError extends Error {
  readonly code = "SIGN_IN_LAPSED";

  constructor() {
    super("SIGN_IN_LAPSED: the sign-in finished after its deadline");
    this.name = "SignInLapsedError";
  }
}

export interface Credentials {
  readonly email: string;
  readonly password: string;
}

/** A registration: the credentials, and the language its confirmation link opens in. */
export interface Registration extends Credentials {
  readonly locale: Locale;
}

export interface SignedIn {
  readonly userId: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly session: IssuedSession;
}

/**
 * Registration, sign-in and sign-out. Every sign-in (registration included) creates a new session
 * and, in the same transaction, revokes the one the browser presented (`presentedToken`, from its
 * `ta_auth`), so a token planted before sign-in is worthless (session fixation). Other sessions of
 * the user are untouched: a user may be signed in on several devices.
 *
 * Nothing here logs a password, a token or a hash; log lines carry ids only.
 */
export interface AccountService {
  /**
   * Creates an unconfirmed account, signs it in and issues its confirmation link, all in one
   * transaction; `EmailTakenError` for a known address.
   */
  register(registration: Registration, presentedToken: string | undefined): Promise<SignedIn>;
  /**
   * `InvalidCredentialsError` for an unknown email and a wrong password alike. With a `deadline`,
   * a right password whose session rotation would commit at or after it throws
   * `SignInLapsedError` and changes nothing.
   */
  signIn(
    credentials: Credentials,
    presentedToken: string | undefined,
    deadline?: Date,
  ): Promise<SignedIn>;
  /** Revokes the presented session; a missing, unknown or ended one is a no-op. */
  signOut(presentedToken: string | undefined): Promise<void>;
  /**
   * Revokes every session of the user, the caller's own (`presentedToken`) included;
   * `AuthRequiredError` and nothing changed when that session has ended meanwhile.
   */
  signOutEverywhere(userId: string, presentedToken: string | undefined): Promise<void>;
}

export interface AccountServiceConfig {
  readonly db: () => PrismaClient;
  readonly now: () => Date;
  readonly logger: Logger;
}

export function createAccountService({ db, now, logger }: AccountServiceConfig): AccountService {
  return {
    async register(registration, presentedToken) {
      const email = normalizeEmail(registration.email);
      const passwordHash = await hashPassword(registration.password);
      const at = now();
      const userId = crypto.randomUUID();
      const session = await db().$transaction(async (tx) => {
        // Lock order: the presented session's row, then the address lock, which
        // `nextAccountChangeSeq` takes in shared mode and holds until this commits; a reset request
        // of the address waits for it, so it never takes a place after this registration's while
        // the account is still uncommitted (ADR 0033).
        await revokeSession(tx, presentedToken, at);
        const createdSeq = await nextAccountChangeSeq(tx, email);
        // The unique index decides a concurrent registration of one address: exactly one insert
        // lands, the other inserts nothing and is refused.
        const { count } = await tx.user.createMany({
          data: [{ id: userId, email, passwordHash, createdAt: at, createdSeq }],
          skipDuplicates: true,
        });
        if (count === 0) {
          throw new EmailTakenError();
        }
        await issueConfirmation(tx, { userId, email, locale: registration.locale, now: at });
        return createSession(tx, userId, at);
      });
      logger.info({ userId }, "account registered");
      return { userId, email, emailVerified: false, session };
    },

    async signIn(credentials, presentedToken, deadline) {
      const user = await db().user.findUnique({
        where: { email: normalizeEmail(credentials.email) },
      });
      if (!(await verifyPassword(user?.passwordHash, credentials.password)) || user === null) {
        logger.info({}, "sign-in refused: invalid credentials");
        throw new InvalidCredentialsError();
      }
      const at = now();
      const session = await db().$transaction(async (tx) => {
        // The password was checked outside the lock. A reset or a change that committed meanwhile
        // replaced the hash and ended every session it saw; a session created now from the old
        // password would outlive it. Under the user lock the hash is final until this commits.
        if ((await lockUser(tx, user.id)) !== user.passwordHash) {
          logger.info({ userId: user.id }, "sign-in refused: the password changed meanwhile");
          throw new InvalidCredentialsError();
        }
        await revokeSession(tx, presentedToken, at);
        const issued = await createSession(tx, user.id, at);
        // Checked last, inside the transaction: a rotation that commits did so before the
        // deadline, and a late one rolls back, so a lapsed attempt leaves the presented session
        // live and its outcome unobservable.
        if (deadline !== undefined && now() >= deadline) {
          throw new SignInLapsedError();
        }
        return issued;
      });
      logger.info({ userId: user.id }, "signed in");
      return {
        userId: user.id,
        email: user.email,
        emailVerified: user.emailVerifiedAt !== null,
        session,
      };
    },

    async signOut(presentedToken) {
      await db().$transaction(async (tx) => {
        const owner = await sessionOwner(tx, presentedToken);
        if (owner === undefined) {
          return;
        }
        // Under its user's row lock like every other session writer, so a password change or a
        // sign-out everywhere that checks this session under the lock is ordered against it.
        await lockUser(tx, owner);
        await revokeSession(tx, presentedToken, now());
      });
      logger.info({}, "signed out");
    },

    async signOutEverywhere(userId, presentedToken) {
      await db().$transaction(async (tx) => {
        await lockUser(tx, userId);
        // The user was resolved from the session before this waited for the lock: a sign-out, a
        // reset or another sign-out everywhere that committed meanwhile ended it, and a request
        // must not act from an ended session.
        const at = await lockLiveSession(tx, userId, presentedToken, now);
        if (at === undefined) {
          throw new AuthRequiredError();
        }
        await revokeUserSessions(tx, userId, at);
      });
      logger.info({ userId }, "signed out everywhere");
    },
  };
}
