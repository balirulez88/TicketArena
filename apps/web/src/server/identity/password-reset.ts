import { randomUUID } from "node:crypto";
import type { Logger } from "@ticketarena/contracts";
import type { PrismaClient, TransactionClient } from "@ticketarena/db";
import type { Locale } from "../../i18n/routing";
import { InvalidCredentialsError, normalizeEmail } from "./accounts";
import { AuthRequiredError, TokenInvalidError } from "./email-confirmation";
import { hashPassword as hashArgon2id, verifyPassword } from "./password";
import { hashSessionToken, lockUser, newSessionToken, revokeUserSessions } from "./user-sessions";

/** A reset link works this long after it was issued (spec: password reset). */
export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;

export const PASSWORD_RESET_REQUESTED = "user.password_reset_requested";

// 32 random bytes in base64url, as `newSessionToken` makes them.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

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
   * Issues a reset link to the address's account, if there is one; answers the same either way.
   * Earlier links stay usable until one of them is redeemed or the password is changed.
   */
  requestReset(email: string, locale: Locale): Promise<void>;
  /**
   * Sets the token's user's password and ends all of their sessions and every other unused reset
   * link, in one transaction; `TokenInvalidError` for any token that cannot be redeemed.
   */
  reset(token: string, password: string): Promise<void>;
  /**
   * Sets a new password when `currentPassword` is right (`InvalidCredentialsError` otherwise), ends
   * every other session of the user and every unused reset link. The session `currentToken` names
   * keeps working; `AuthRequiredError` when it has ended meanwhile.
   */
  change(
    userId: string,
    currentToken: string | undefined,
    passwords: { readonly currentPassword: string; readonly newPassword: string },
  ): Promise<void>;
}

export interface PasswordServiceConfig {
  readonly db: () => PrismaClient;
  readonly now: () => Date;
  readonly logger: Logger;
  /** The argon2id hasher of new passwords; injectable so a test can observe when it runs. */
  readonly hashPassword?: (password: string) => Promise<string>;
}

export function createPasswordService({
  db,
  now,
  logger,
  hashPassword = hashArgon2id,
}: PasswordServiceConfig): PasswordService {
  return {
    async requestReset(email, locale) {
      const user = await db().user.findUnique({ where: { email: normalizeEmail(email) } });
      if (user === null) {
        return;
      }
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
      logger.info({ userId: user.id }, "password reset link issued");
    },

    async reset(token, password) {
      if (!TOKEN_SHAPE.test(token)) {
        throw new TokenInvalidError();
      }
      const tokenHash = await hashSessionToken(token);
      // A cheap read without a lock before any argon2 work: this procedure needs no sign-in and has
      // no rate limit, so a made-up, used or expired token must not cost the server a hash. It only
      // filters; the conditional UPDATE under the user lock below is still the decision.
      const found = await db().passwordResetToken.findFirst({
        where: { tokenHash, usedAt: null, invalidatedAt: null, expiresAt: { gt: now() } },
        select: { userId: true },
      });
      if (found === null) {
        throw new TokenInvalidError();
      }
      // Hashed before the transaction: argon2 takes a while, and the user lock is held for none of it.
      const passwordHash = await hashPassword(password);
      const userId = await db().$transaction(async (tx) => {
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
        return found.userId;
      });
      logger.info({ userId }, "password reset");
    },

    async change(userId, currentToken, { currentPassword, newPassword }) {
      const user = await db().user.findUnique({ where: { id: userId } });
      if (user === null) {
        throw new AuthRequiredError();
      }
      if (!(await verifyPassword(user.passwordHash, currentPassword))) {
        logger.info({ userId }, "password change refused: wrong current password");
        throw new InvalidCredentialsError();
      }
      const passwordHash = await hashPassword(newPassword);
      await db().$transaction(async (tx) => {
        // The current password was checked against this hash, outside the lock. A reset or another
        // change that committed meanwhile replaced it, and the password checked is then no longer
        // the current one.
        if ((await lockUser(tx, userId)) !== user.passwordHash) {
          throw new InvalidCredentialsError();
        }
        const at = now();
        const { kept } = await revokeUserSessions(tx, userId, at, { keep: currentToken });
        // The browser's own session must still be live: a reset or a sign-out everywhere that
        // committed first ended it, and a change must never outlive the session that made it.
        if (!kept) {
          throw new AuthRequiredError();
        }
        await invalidateResetTokens(tx, userId, at);
        await tx.user.update({ where: { id: userId }, data: { passwordHash } });
      });
      logger.info({ userId }, "password changed");
    },
  };
}
