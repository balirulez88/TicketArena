import type { TransactionClient } from "@ticketarena/db";

/** An email as the `identity.users` unique index compares it: trimmed and lower-cased. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** A fresh, unguessable token (32 random bytes in base64url: 43 characters, 256 bits). */
export function newSessionToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

/**
 * The only form of a token the database holds: a leaked table authenticates nothing. A plain
 * SHA-256 is enough because the token is random (no dictionary to try).
 */
export async function hashSessionToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Buffer.from(digest).toString("hex");
}

/**
 * Takes the user's row lock (`FOR UPDATE`) and returns the password hash read under it, or
 * `undefined` when there is no such user. Every identity transaction that writes a user's password,
 * sessions or tokens takes this lock first (a sign-out included: it takes the lock of the user its
 * session belongs to), so per user they run one at a time and always in one
 * lock order (user row, then the rows it governs), which also keeps them free of deadlocks.
 */
export async function lockUser(tx: TransactionClient, userId: string): Promise<string | undefined> {
  const [row] = await tx.$queryRaw<{ passwordHash: string }[]>`
    SELECT "passwordHash" FROM "identity"."users" WHERE "id" = ${userId}::uuid FOR UPDATE`;
  return row?.passwordHash;
}
