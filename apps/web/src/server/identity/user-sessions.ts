import type { PrismaClient, TransactionClient } from "@ticketarena/db";
import { toHex } from "./hmac";

/** The authentication cookie: a user session's token. `ta_session` stays the device identity. */
export const AUTH_COOKIE = "ta_auth";

/** Absolute: a session ends this long after sign-in, however often it is used (ADR 0032). */
export const USER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// 32 random bytes in base64url: 43 characters, 256 bits.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** A fresh, unguessable session token for the `ta_auth` cookie. */
export function newSessionToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

/**
 * The only form of a token the database holds: a leaked `user_sessions` table authenticates
 * nothing. A plain SHA-256 is enough because the token is random (no dictionary to try).
 */
export async function hashSessionToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return toHex(new Uint8Array(digest));
}

export interface LiveUserSession {
  readonly id: string;
  readonly userId: string;
  readonly email: string;
  readonly emailVerified: boolean;
}

/** The live session a token belongs to, or `undefined`: unknown, malformed, revoked or expired. */
export async function findLiveSession(
  db: PrismaClient,
  token: string,
  now: Date,
): Promise<LiveUserSession | undefined> {
  if (!TOKEN_SHAPE.test(token)) {
    return undefined;
  }
  const session = await db.userSession.findUnique({
    where: { tokenHash: await hashSessionToken(token) },
    include: { user: true },
  });
  if (session === null || session.revokedAt !== null || session.expiresAt <= now) {
    return undefined;
  }
  return {
    id: session.id,
    userId: session.userId,
    email: session.user.email,
    emailVerified: session.user.emailVerifiedAt !== null,
  };
}

/**
 * Revokes the live session a token belongs to, if any. Unknown or already ended tokens change
 * nothing, so a revocation can be repeated and a planted token costs nothing.
 */
export async function revokeSession(
  tx: TransactionClient,
  token: string | undefined,
  now: Date,
): Promise<void> {
  if (token === undefined || !TOKEN_SHAPE.test(token)) {
    return;
  }
  await tx.userSession.updateMany({
    where: { tokenHash: await hashSessionToken(token), revokedAt: null },
    data: { revokedAt: now },
  });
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

/** The id of the user a token's session belongs to, live or not; `undefined` for any other token. */
export async function sessionOwner(
  tx: TransactionClient,
  token: string | undefined,
): Promise<string | undefined> {
  if (token === undefined || !TOKEN_SHAPE.test(token)) {
    return undefined;
  }
  const session = await tx.userSession.findUnique({
    where: { tokenHash: await hashSessionToken(token) },
    select: { userId: true },
  });
  return session?.userId;
}

/**
 * Locks the session a token names (`FOR UPDATE`), then reads the clock and returns that time when
 * the session is a live session of the user at it; `undefined` otherwise. Call it under the user's
 * row lock, after `lockUser`: the session row lock makes any transaction that ends this session (a
 * sign-out, a sign-in that rotates it, a reset or a sign-out everywhere) either commit before the
 * answer, which then sees it ended, or wait until the caller commits. The caller may therefore act
 * from this session until it commits, and uses the returned time for everything it writes.
 */
export async function lockLiveSession(
  tx: TransactionClient,
  userId: string,
  token: string | undefined,
  now: () => Date,
): Promise<Date | undefined> {
  if (token === undefined || !TOKEN_SHAPE.test(token)) {
    return undefined;
  }
  const tokenHash = await hashSessionToken(token);
  await tx.$queryRaw`
    SELECT 1 FROM "identity"."user_sessions" WHERE "tokenHash" = ${tokenHash} FOR UPDATE`;
  // Both read after the lock is held: the row's latest committed state, and the time, since the
  // wait for the lock may outlast the session, which must then count as ended.
  const at = now();
  const live = await tx.userSession.count({
    where: { userId, tokenHash, revokedAt: null, expiresAt: { gt: at } },
  });
  return live === 1 ? at : undefined;
}

/**
 * Ends every live session of the user, except the one `keep` names. Run inside the caller's
 * transaction, under the user's row lock, so a password change, a reset and a sign-out everywhere
 * of one user are ordered; a caller that keeps its own session has checked it with
 * `lockLiveSession` first.
 */
export async function revokeUserSessions(
  tx: TransactionClient,
  userId: string,
  now: Date,
  { keep }: { readonly keep?: string | undefined } = {},
): Promise<void> {
  const keepHash =
    keep === undefined || !TOKEN_SHAPE.test(keep) ? undefined : await hashSessionToken(keep);
  await tx.userSession.updateMany({
    where: {
      userId,
      revokedAt: null,
      ...(keepHash === undefined ? {} : { tokenHash: { not: keepHash } }),
    },
    data: { revokedAt: now },
  });
}

/** A new session's token, created at `issuedAt` and valid until `expiresAt`. */
export interface IssuedSession {
  readonly token: string;
  readonly issuedAt: Date;
  readonly expiresAt: Date;
}

/** Creates a live session for the user and returns its token; only the hash is stored. */
export async function createSession(
  tx: TransactionClient,
  userId: string,
  now: Date,
): Promise<IssuedSession> {
  const token = newSessionToken();
  const expiresAt = new Date(now.getTime() + USER_SESSION_TTL_MS);
  await tx.userSession.create({
    data: {
      id: crypto.randomUUID(),
      userId,
      tokenHash: await hashSessionToken(token),
      createdAt: now,
      expiresAt,
    },
  });
  return { token, issuedAt: now, expiresAt };
}

const COOKIE_ATTRIBUTES = ["Path=/", "HttpOnly", "Secure", "SameSite=Lax"];

/** The Set-Cookie header that hands the browser a session; it expires with the session. */
export function authSetCookie(session: IssuedSession): string {
  const maxAge = Math.floor((session.expiresAt.getTime() - session.issuedAt.getTime()) / 1000);
  return [`${AUTH_COOKIE}=${session.token}`, ...COOKIE_ATTRIBUTES, `Max-Age=${maxAge}`].join("; ");
}

/** The Set-Cookie header that removes `ta_auth` from the browser. */
export function authClearCookie(): string {
  return [`${AUTH_COOKIE}=`, ...COOKIE_ATTRIBUTES, "Max-Age=0"].join("; ");
}

/**
 * A request's `ta_auth` cookie as procedures see it: the token the browser presented (unverified),
 * and the response's way to hand it a new one or remove it. Procedures never touch headers.
 */
export interface AuthCookie {
  readonly presented: string | undefined;
  issue(session: IssuedSession): void;
  clear(): void;
}
