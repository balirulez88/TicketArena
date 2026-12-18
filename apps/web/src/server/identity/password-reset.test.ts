import { randomUUID } from "node:crypto";
import { silentLogger } from "@ticketarena/contracts";
import { setupTestDatabase, setupTestUpstash } from "@ticketarena/test-infra";
import { afterAll, describe, expect, test } from "vitest";
import { refusedUrl } from "../testing/fake-upstash";
import { lazyBooking } from "../trpc";
import {
  type AccountLimits,
  AccountLimitsUnavailableError,
  createAccountLimits,
  PASSWORD_RESETS_PER_ADDRESS,
  RateLimitedError,
  SIGN_IN_FAILURES_PER_EMAIL,
} from "./account-limits";
import { InvalidCredentialsError } from "./accounts";
import { TokenInvalidError } from "./email-confirmation";
import { hashPassword, verifyPassword } from "./password";
import { createPasswordService, PASSWORD_RESET_TTL_MS } from "./password-reset";
import { createSession } from "./user-sessions";

// `resetPassword` needs no sign-in, so a made-up token must cost the server no argon2 hash: the
// password is hashed only once a usable token was found, and only for a request its limit let
// through. A password change likewise runs no argon2 for a request its limit refuses. Observed
// through the service's hasher seam, which here records every call and hands it to the real
// argon2id functions. Real Postgres and Redis (Upstash REST); the clock is the injected `now`.

const database = setupTestDatabase();
const upstash = setupTestUpstash();
const booking = lazyBooking(() => ({ DATABASE_URL: database.url, DATABASE_DRIVER: "pg" }));
const db = () => booking.db();

afterAll(async () => {
  await booking.db().$disconnect();
});

const PASSWORD = "correct horse battery staple";
const NEW_PASSWORD = "a brand new passphrase";
const ISSUED_AT = new Date("2027-04-01T10:00:00.000Z");

/** The limits of one client address over the test store, on a key namespace of their own. */
function limitsFor(address: string, url = upstash.url): AccountLimits {
  const env = { VERCEL: "1", UPSTASH_REDIS_REST_URL: url, UPSTASH_REDIS_REST_TOKEN: upstash.token };
  return createAccountLimits({
    readEnv: () => env,
    logger: silentLogger,
    prefix: `${upstash.prefix}${randomUUID()}:`,
  })(new Headers({ "x-vercel-forwarded-for": address }));
}

/** A service whose clock reads `at`, and the argon2 calls it has made so far. */
function service(at: Date = ISSUED_AT, limits: AccountLimits = limitsFor("198.51.100.1")) {
  const hashed: string[] = [];
  const verified: string[] = [];
  const passwords = createPasswordService({
    db,
    now: () => at,
    logger: silentLogger,
    limits,
    hasher: {
      hash: (password) => {
        hashed.push(password);
        return hashPassword(password);
      },
      verify: (passwordHash, password) => {
        verified.push(password);
        return verifyPassword(passwordHash, password);
      },
    },
  });
  return { passwords, hashed, verified };
}

/** A user with one reset link, as `requestReset` issues it; returns the link's token. */
async function userWithResetLink(): Promise<string> {
  const userId = randomUUID();
  const email = `buyer-${userId}@example.com`;
  await db().user.create({
    data: { id: userId, email, passwordHash: "unused", createdAt: ISSUED_AT },
  });
  await service().passwords.requestReset(email, "en");
  const event = await db().identityOutboxEvent.findFirstOrThrow({ where: { aggregateId: userId } });
  const link = (event.payload as { payload: { link: string } }).payload.link;
  return new URL(link, "http://x").searchParams.get("token") ?? "";
}

/** A signed-in user whose password is `PASSWORD`; returns the id and the session's token. */
async function signedInUser(): Promise<{ userId: string; token: string }> {
  const userId = randomUUID();
  await db().user.create({
    data: {
      id: userId,
      email: `buyer-${userId}@example.com`,
      passwordHash: await hashPassword(PASSWORD),
      createdAt: ISSUED_AT,
    },
  });
  const { token } = await db().$transaction((tx) => createSession(tx, userId, ISSUED_AT));
  return { userId, token };
}

const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("PasswordService.reset hashes the new password only for a usable token", () => {
  test("an unknown token is TOKEN_INVALID and the hasher is never called", async () => {
    const { passwords, hashed } = service();

    await expect(passwords.reset("A".repeat(43), NEW_PASSWORD)).rejects.toBeInstanceOf(
      TokenInvalidError,
    );

    expect(hashed).toEqual([]);
  });

  test("an expired token is TOKEN_INVALID and the hasher is never called", async () => {
    const token = await userWithResetLink();
    const { passwords, hashed } = service(new Date(ISSUED_AT.getTime() + PASSWORD_RESET_TTL_MS));

    await expect(passwords.reset(token, NEW_PASSWORD)).rejects.toBeInstanceOf(TokenInvalidError);

    expect(hashed).toEqual([]);
  });

  test("a used token is TOKEN_INVALID and the hasher is never called again", async () => {
    const token = await userWithResetLink();
    await service().passwords.reset(token, NEW_PASSWORD);
    const { passwords, hashed } = service();

    await expect(passwords.reset(token, NEW_PASSWORD)).rejects.toBeInstanceOf(TokenInvalidError);

    expect(hashed).toEqual([]);
  });

  test("a usable token hashes the new password once", async () => {
    const token = await userWithResetLink();
    const { passwords, hashed } = service();

    await passwords.reset(token, NEW_PASSWORD);

    expect(hashed).toEqual([NEW_PASSWORD]);
  });
});

describe("a refused password request runs no argon2", () => {
  test("a usable token's reset refused by its address's limit is RATE_LIMITED and hashes nothing", async () => {
    const token = await userWithResetLink();
    const limits = limitsFor("203.0.113.70");
    for (let attempt = 0; attempt < PASSWORD_RESETS_PER_ADDRESS; attempt += 1) {
      await expect(
        service(ISSUED_AT, limits).passwords.reset("A".repeat(43), NEW_PASSWORD),
      ).rejects.toBeInstanceOf(TokenInvalidError);
    }
    const { passwords, hashed } = service(ISSUED_AT, limits);

    expect(await rejection(passwords.reset(token, NEW_PASSWORD))).toBeInstanceOf(RateLimitedError);

    expect(hashed).toEqual([]);
  });

  test("a usable token's reset while the limits' store is down is refused and hashes nothing", async () => {
    const token = await userWithResetLink();
    const { passwords, hashed } = service(ISSUED_AT, limitsFor("203.0.113.71", await refusedUrl()));

    expect(await rejection(passwords.reset(token, NEW_PASSWORD))).toBeInstanceOf(
      AccountLimitsUnavailableError,
    );

    expect(hashed).toEqual([]);
  });

  test("after five wrong current passwords a change within the minute is RATE_LIMITED, even with the right one, and runs no argon2", async () => {
    const { userId, token } = await signedInUser();
    const limits = limitsFor("203.0.113.72");
    for (let attempt = 0; attempt < SIGN_IN_FAILURES_PER_EMAIL; attempt += 1) {
      await expect(
        service(ISSUED_AT, limits).passwords.change(userId, token, {
          currentPassword: "not the password at all",
          newPassword: NEW_PASSWORD,
        }),
      ).rejects.toBeInstanceOf(InvalidCredentialsError);
    }
    const { passwords, hashed, verified } = service(new Date(ISSUED_AT.getTime() + 1000), limits);

    expect(
      await rejection(
        passwords.change(userId, token, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
      ),
    ).toBeInstanceOf(RateLimitedError);

    expect(verified).toEqual([]);
    expect(hashed).toEqual([]);
  });

  test("a change while the limits' store is down is refused and runs no argon2", async () => {
    const { userId, token } = await signedInUser();
    const { passwords, hashed, verified } = service(
      ISSUED_AT,
      limitsFor("203.0.113.73", await refusedUrl()),
    );

    expect(
      await rejection(
        passwords.change(userId, token, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
      ),
    ).toBeInstanceOf(AccountLimitsUnavailableError);

    expect(verified).toEqual([]);
    expect(hashed).toEqual([]);
  });
});
