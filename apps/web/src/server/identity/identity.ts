import type { PrismaClient } from "@ticketarena/db";
import { signHex, toHex, verifyHex } from "./hmac";
import { AUTH_COOKIE, findLiveSession } from "./user-sessions";

export const SESSION_COOKIE = "ta_session";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * `sessionId` is always the device identity (`ta_session`), for a user too: the waiting room and
 * admission key on the device. A `user` is resolved only from a live `ta_auth` session (ADR 0032).
 * The booking core only ever sees a Principal, never cookies (ADR 0012).
 */
export type Principal =
  | { readonly kind: "guest"; readonly sessionId: string }
  | {
      readonly kind: "user";
      readonly sessionId: string;
      readonly userId: string;
      readonly email: string;
      readonly emailVerified: boolean;
    };

export interface CookieReader {
  get(name: string): { readonly value: string } | undefined;
}

export interface IdentityService {
  resolve(cookies: CookieReader): Promise<Principal>;
}

export function buyerKey(principal: Principal): string {
  return principal.kind === "user" ? principal.userId : principal.sessionId;
}

function newSessionId(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(16)));
}

/** Cookie value `<128-bit hex id>.<hex HMAC-SHA256 of the id>`. */
export async function issueSessionCookieValue(secret: string): Promise<string> {
  const sessionId = newSessionId();
  return `${sessionId}.${await signHex(secret, sessionId)}`;
}

export async function verifySessionCookieValue(
  secret: string,
  value: string,
): Promise<string | undefined> {
  const parts = value.split(".");
  if (parts.length !== 2) {
    return undefined;
  }
  const [sessionId, signatureHex] = parts;
  if (!(sessionId && /^[0-9a-f]{32}$/.test(sessionId))) {
    return undefined;
  }
  return (await verifyHex(secret, sessionId, signatureHex ?? "")) ? sessionId : undefined;
}

export interface IdentityConfig {
  readonly sessionSecret: string;
  /** Called only when the request carries a `ta_auth` cookie, so guests never need a database. */
  readonly db: () => PrismaClient;
  readonly now: () => Date;
}

export function createIdentityService(config: IdentityConfig): IdentityService {
  return {
    async resolve(cookies) {
      const value = cookies.get(SESSION_COOKIE)?.value;
      const verified = value
        ? await verifySessionCookieValue(config.sessionSecret, value)
        : undefined;
      // A guest never fails to resolve. Without a trusted cookie the id is ephemeral; the proxy
      // persists a fresh one on the response.
      const sessionId = verified ?? newSessionId();
      // `ta_session` never authenticates on its own: only a live session behind `ta_auth` does.
      const token = cookies.get(AUTH_COOKIE)?.value;
      const session = token ? await findLiveSession(config.db(), token, config.now()) : undefined;
      if (session === undefined) {
        return { kind: "guest", sessionId };
      }
      return {
        kind: "user",
        sessionId,
        userId: session.userId,
        email: session.email,
        emailVerified: session.emailVerified,
      };
    },
  };
}
