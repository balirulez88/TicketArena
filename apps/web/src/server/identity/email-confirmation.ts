import { randomUUID } from "node:crypto";
import type { Logger } from "@ticketarena/contracts";
import type { PrismaClient, TransactionClient } from "@ticketarena/db";
import type { Locale } from "../../i18n/routing";
import { RateLimitedError } from "./account-limits";
import { type ResendLimit, ResendLimitUnavailableError } from "./confirmation-resend-limit";
import { hashSessionToken, newSessionToken } from "./user-sessions";

/** A confirmation link works this long after it was issued (spec: email confirmation). */
export const EMAIL_CONFIRMATION_TTL_MS = 24 * 60 * 60 * 1000;

export const VERIFICATION_REQUESTED = "user.verification_requested";

// 32 random bytes in base64url, as `newSessionToken` makes them.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/**
 * An unknown, malformed, expired, used or replaced confirmation token. One answer for all of them,
 * so a guess learns nothing about which tokens exist.
 */
export class TokenInvalidError extends Error {
  readonly code = "TOKEN_INVALID";

  constructor() {
    super("TOKEN_INVALID: the link is invalid or has expired");
    this.name = "TokenInvalidError";
  }
}

/** The procedure needs a signed-in user and the caller is a guest. */
export class AuthRequiredError extends Error {
  readonly code = "AUTH_REQUIRED";

  constructor() {
    super("AUTH_REQUIRED: sign in first");
    this.name = "AuthRequiredError";
  }
}

export interface ConfirmationRequest {
  readonly userId: string;
  readonly email: string;
  readonly locale: Locale;
  readonly now: Date;
}

/**
 * Issues a new confirmation link inside the caller's transaction: every earlier unused token of
 * the user is invalidated, the new token's hash is stored, and `user.verification_requested`
 * (address and link) goes to the identity outbox. All in one transaction (ADR 0003), so a mail is
 * requested exactly when its token exists, and an older link stops working exactly when a newer
 * one is on its way. The raw token leaves only inside the event.
 */
export async function issueConfirmation(
  tx: TransactionClient,
  { userId, email, locale, now }: ConfirmationRequest,
): Promise<void> {
  await tx.emailVerificationToken.updateMany({
    where: { userId, usedAt: null, invalidatedAt: null },
    data: { invalidatedAt: now },
  });
  const token = newSessionToken();
  await tx.emailVerificationToken.create({
    data: {
      id: randomUUID(),
      userId,
      tokenHash: await hashSessionToken(token),
      createdAt: now,
      expiresAt: new Date(now.getTime() + EMAIL_CONFIRMATION_TTL_MS),
    },
  });
  const id = randomUUID();
  await tx.identityOutboxEvent.create({
    data: {
      id,
      aggregateType: "user",
      aggregateId: userId,
      eventType: VERIFICATION_REQUESTED,
      // A mail starts its own chain: a fresh correlation id, caused by no other event.
      payload: {
        id,
        type: VERIFICATION_REQUESTED,
        version: 1,
        occurredAt: now.toISOString(),
        correlationId: randomUUID(),
        causationId: null,
        payload: { userId, email, link: `/${locale}/confirm-email?token=${token}` },
      },
    },
  });
}

/**
 * Confirming an email and requesting a new link. Nothing here logs a token, its hash or the link;
 * log lines carry the user id only.
 */
export interface EmailConfirmationService {
  /** Confirms the token's user; `TokenInvalidError` for any token that cannot be redeemed. */
  confirm(token: string): Promise<void>;
  /**
   * Sends the user a new link (`sent: true`), or nothing to a confirmed user (`sent: false`).
   * `RateLimitedError` past the limit; `ResendLimitUnavailableError` when it cannot be checked.
   */
  resend(userId: string, locale: Locale): Promise<{ readonly sent: boolean }>;
}

export interface EmailConfirmationConfig {
  readonly db: () => PrismaClient;
  readonly now: () => Date;
  readonly logger: Logger;
  /** Absent means unconfigured: resends are refused (fail closed). */
  readonly resendLimit: ResendLimit | undefined;
}

export function createEmailConfirmationService({
  db,
  now,
  logger,
  resendLimit,
}: EmailConfirmationConfig): EmailConfirmationService {
  return {
    async confirm(token) {
      if (!TOKEN_SHAPE.test(token)) {
        throw new TokenInvalidError();
      }
      const tokenHash = await hashSessionToken(token);
      const userId = await db().$transaction(async (tx) => {
        // Locks in the order a resend takes them, user row first and then the tokens, so a
        // confirmation and a resend of one user queue instead of deadlocking. The token is only
        // looked up here; whether it can be redeemed is decided below, after the user lock.
        const [found] = await tx.$queryRaw<{ userId: string }[]>`
          SELECT "userId"::text AS "userId" FROM "identity"."email_verification_tokens"
          WHERE "tokenHash" = ${tokenHash}`;
        if (found === undefined) {
          throw new TokenInvalidError();
        }
        await tx.$queryRaw`
          SELECT 1 FROM "identity"."users" WHERE "id" = ${found.userId}::uuid FOR UPDATE`;
        // Read after the lock: the wait for it may outlast the link, which must then be refused.
        const at = now();
        // One conditional UPDATE is the whole decision: a concurrent redemption of the same token
        // waits for the user lock and then finds `usedAt` set, and a resend that committed first
        // has set `invalidatedAt`. So exactly one redemption wins, and never one of a replaced link.
        const [redeemed] = await tx.$queryRaw<{ userId: string }[]>`
          UPDATE "identity"."email_verification_tokens"
          SET "usedAt" = ${at}
          WHERE "tokenHash" = ${tokenHash}
            AND "usedAt" IS NULL
            AND "invalidatedAt" IS NULL
            AND "expiresAt" > ${at}
          RETURNING "userId"::text AS "userId"`;
        if (redeemed === undefined) {
          throw new TokenInvalidError();
        }
        await tx.user.updateMany({
          where: { id: redeemed.userId, emailVerifiedAt: null },
          data: { emailVerifiedAt: at },
        });
        return redeemed.userId;
      });
      logger.info({ userId }, "email confirmed");
    },

    async resend(userId, locale) {
      const user = await db().user.findUnique({ where: { id: userId } });
      if (user === null) {
        throw new AuthRequiredError();
      }
      // Checked before the limit, so a confirmed user's no-op never uses up the allowance.
      if (user.emailVerifiedAt !== null) {
        return { sent: false };
      }
      if (resendLimit === undefined) {
        throw new ResendLimitUnavailableError();
      }
      const decision = await resendLimit(userId);
      if (!decision.allowed) {
        logger.info({ userId }, "confirmation resend refused: rate limited");
        throw new RateLimitedError(decision.retryAfterMs);
      }
      const sent = await db().$transaction(async (tx) => {
        // The user row lock orders this resend against a concurrent confirmation, which takes the
        // same lock first (one lock order, so no deadlock): a confirmation that committed first is
        // seen here and nothing is sent.
        const [locked] = await tx.$queryRaw<{ verified: boolean }[]>`
          SELECT "emailVerifiedAt" IS NOT NULL AS "verified"
          FROM "identity"."users" WHERE "id" = ${userId}::uuid FOR UPDATE`;
        if (locked === undefined || locked.verified) {
          return false;
        }
        await issueConfirmation(tx, { userId, email: user.email, locale, now: now() });
        return true;
      });
      logger.info({ userId, sent }, "confirmation resend handled");
      return { sent };
    },
  };
}
