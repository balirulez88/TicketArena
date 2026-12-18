import { randomUUID } from "node:crypto";
import { silentLogger } from "@ticketarena/contracts";
import { PASSWORD_RESET_TTL_MS, postgresClock } from "@ticketarena/identity";
import { setupTestDatabase, setupTestUpstash } from "@ticketarena/test-infra";
import { afterAll, describe, expect, test } from "vitest";
import { refusedUrl } from "../testing/fake-upstash";
import { deliverResetRequests, resetRequestsFor } from "../testing/reset-requests";
import { lazyBooking } from "../trpc";
import {
  type AccountLimits,
  AccountLimitsUnavailableError,
  createAccountLimits,
  PASSWORD_RESETS_PER_ADDRESS,
  RateLimitedError,
  SIGN_IN_FAILURES_PER_EMAIL,
  SIGN_IN_RESERVATION_MS,
} from "./account-limits";
import { createAccountService, InvalidCredentialsError } from "./accounts";
import { TokenInvalidError } from "./email-confirmation";
import { hashPassword, verifyPassword } from "./password";
import { createPasswordService, PasswordChangeLapsedError } from "./password-reset";
import { createSession, hashSessionToken } from "./user-sessions";

// `resetPassword` needs no sign-in, so a made-up token must cost the server no argon2 hash: the
// password is hashed only once a usable token was found, and only for a request its limit let
// through. A password change likewise runs no argon2 for a request its limit refuses. Observed
// through the service's hasher seam, which here records every call and hands it to the real
// argon2id functions. Real Postgres and Redis (Upstash REST); the clock is the injected `now`, and
// Postgres's clock is pinned to it, except where a test runs a web clock hours off Postgres's.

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

/** A service whose clocks (its own and Postgres's) read `at`, and the argon2 calls so far. */
function service(at: Date = ISSUED_AT, limits: AccountLimits = limitsFor("198.51.100.1")) {
  const hashed: string[] = [];
  const verified: string[] = [];
  const passwords = createPasswordService({
    db,
    now: () => at,
    databaseClock: async () => at,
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

/**
 * A user with one reset link, as `requestReset` and the background step issue it (at `ISSUED_AT`);
 * returns the link's token.
 */
async function userWithResetLink(): Promise<string> {
  const userId = randomUUID();
  const email = `buyer-${userId}@example.com`;
  await db().user.create({
    data: { id: userId, email, passwordHash: "unused", createdAt: ISSUED_AT },
  });
  await service().passwords.requestReset(email, "en");
  await deliverResetRequests(db, email, async () => ISSUED_AT);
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

describe("PasswordService.requestReset writes only events its contract accepts", () => {
  test("an address over 254 characters once normalized is refused and records nothing", async () => {
    // "İ" lower-cases to two code units: within the bound as typed, twice over it as recorded.
    const email = "İ".repeat(254);
    const before = (await resetRequestsFor(db, email)).length;

    await expect(service().passwords.requestReset(email, "en")).rejects.toThrow();

    expect(await resetRequestsFor(db, email)).toHaveLength(before);
  });
});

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

describe("PasswordService.change keeps its sign-in reservation through both argon2 operations", () => {
  // The reservation is taken at ISSUED_AT and ends this much later.
  const RESERVATION_END = new Date(ISSUED_AT.getTime() + SIGN_IN_RESERVATION_MS);

  /**
   * A service whose clock starts at ISSUED_AT and is moved by the argon2 work: to `afterVerify`
   * once the current password was checked, to `afterHash` once the new one was hashed.
   */
  function clockedService(
    address: string,
    moves: { readonly afterVerify?: Date; readonly afterHash?: Date },
    hashed: string[] = [],
  ) {
    let at = ISSUED_AT;
    return createPasswordService({
      db,
      now: () => at,
      databaseClock: async () => at,
      logger: silentLogger,
      limits: limitsFor(address),
      hasher: {
        hash: async (password) => {
          hashed.push(password);
          const passwordHash = await hashPassword(password);
          at = moves.afterHash ?? at;
          return passwordHash;
        },
        verify: async (passwordHash, password) => {
          const right = await verifyPassword(passwordHash, password);
          at = moves.afterVerify ?? at;
          return right;
        },
      },
    });
  }

  /** A signed-in user with a second session and an unused reset link. */
  async function account() {
    const { userId, token } = await signedInUser();
    const other = await db().$transaction((tx) => createSession(tx, userId, ISSUED_AT));
    const { email } = await db().user.findUniqueOrThrow({ where: { id: userId } });
    await service().passwords.requestReset(email, "en");
    await deliverResetRequests(db, email, async () => ISSUED_AT);
    return { userId, token, otherToken: other.token };
  }

  /** The password is still `PASSWORD`, the other session is live and the reset link unused. */
  async function expectUnchanged(userId: string): Promise<void> {
    const user = await db().user.findUniqueOrThrow({ where: { id: userId } });
    expect(await verifyPassword(user.passwordHash, PASSWORD)).toBe(true);
    expect(await db().userSession.count({ where: { userId, revokedAt: null } })).toBe(2);
    expect(await db().passwordResetToken.findMany({ where: { userId } })).toMatchObject([
      { usedAt: null, invalidatedAt: null },
    ]);
  }

  test("a right current password whose new password is hashed only at the reservation's end is refused as lapsed and changes nothing", async () => {
    const { userId, token } = await account();
    const passwords = clockedService("203.0.113.80", { afterHash: RESERVATION_END });

    expect(
      await rejection(
        passwords.change(userId, token, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
      ),
    ).toBeInstanceOf(PasswordChangeLapsedError);

    await expectUnchanged(userId);
  });

  test("a right current password whose check ends at the reservation's end is refused as lapsed and never hashes the new one", async () => {
    const { userId, token } = await account();
    const hashed: string[] = [];
    const passwords = clockedService("203.0.113.83", { afterVerify: RESERVATION_END }, hashed);

    expect(
      await rejection(
        passwords.change(userId, token, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
      ),
    ).toBeInstanceOf(PasswordChangeLapsedError);

    expect(hashed).toEqual([]);
    await expectUnchanged(userId);
  });

  test("a change whose session ended while it waited, decided past the reservation's end, is refused as lapsed, not AUTH_REQUIRED", async () => {
    const { userId, token } = await account();
    await db().userSession.update({
      where: { tokenHash: await hashSessionToken(token) },
      data: { revokedAt: ISSUED_AT },
    });
    const passwords = clockedService("203.0.113.84", { afterHash: RESERVATION_END });

    expect(
      await rejection(
        passwords.change(userId, token, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
      ),
    ).toBeInstanceOf(PasswordChangeLapsedError);
  });

  test("a wrong current password checked only at the reservation's end is refused as lapsed, without a verdict", async () => {
    const { userId, token } = await account();
    const passwords = clockedService("203.0.113.81", { afterVerify: RESERVATION_END });

    expect(
      await rejection(
        passwords.change(userId, token, {
          currentPassword: "not the password at all",
          newPassword: NEW_PASSWORD,
        }),
      ),
    ).toBeInstanceOf(PasswordChangeLapsedError);

    await expectUnchanged(userId);
  });

  test("a right current password whose new password is hashed just inside the reservation commits", async () => {
    const { userId, token, otherToken } = await account();
    const passwords = clockedService("203.0.113.82", {
      afterHash: new Date(RESERVATION_END.getTime() - 1),
    });

    await passwords.change(userId, token, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });

    const user = await db().user.findUniqueOrThrow({ where: { id: userId } });
    expect(await verifyPassword(user.passwordHash, NEW_PASSWORD)).toBe(true);
    const sessions = await db().userSession.findMany({ where: { userId, revokedAt: null } });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.tokenHash).not.toBe(await hashSessionToken(otherToken));
    expect(await db().passwordResetToken.findMany({ where: { userId } })).toMatchObject([
      { usedAt: null, invalidatedAt: new Date(RESERVATION_END.getTime() - 1) },
    ]);
  });
});

describe("a reset request is ordered against a password change by the account event sequence, not the web instance's clock", () => {
  // Each web instance's clock is hours off from Postgres's; Postgres's clock is the real one.
  const SKEW_MS = 3 * 60 * 60 * 1000;

  /** A service on the real Postgres clock whose own clock is `skewMs` off the real time. */
  function skewedService(skewMs: number, address: string) {
    return createPasswordService({
      db,
      now: () => new Date(Date.now() + skewMs),
      logger: silentLogger,
      limits: limitsFor(address),
    });
  }

  /** A user registered a minute ago by Postgres's clock, signed in on a clock `skewMs` off. */
  async function signedInSkewed(skewMs: number) {
    const userId = randomUUID();
    const email = `buyer-${userId}@example.com`;
    const createdAt = new Date((await postgresClock(db())).getTime() - 60_000);
    await db().user.create({
      data: { id: userId, email, passwordHash: await hashPassword(PASSWORD), createdAt },
    });
    const { token } = await db().$transaction((tx) =>
      createSession(tx, userId, new Date(Date.now() + skewMs)),
    );
    return { userId, email, token };
  }

  test("a request made before a change, on a clock hours ahead, issues no link", async () => {
    const { userId, email, token } = await signedInSkewed(-SKEW_MS);
    await skewedService(SKEW_MS, "203.0.113.90").requestReset(email, "en");
    await skewedService(-SKEW_MS, "203.0.113.91").change(userId, token, {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });

    await deliverResetRequests(db, email);

    expect(await db().passwordResetToken.count({ where: { userId } })).toBe(0);
  });

  test("a request made after a change, on a clock hours behind, issues a link", async () => {
    const { userId, email, token } = await signedInSkewed(SKEW_MS);
    await skewedService(SKEW_MS, "203.0.113.92").change(userId, token, {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    await skewedService(-SKEW_MS, "203.0.113.93").requestReset(email, "en");

    await deliverResetRequests(db, email);

    expect(await db().passwordResetToken.count({ where: { userId } })).toBe(1);
  });
});

describe("a reset request is ordered against a registration by the account event sequence, not the web instance's clock", () => {
  const SKEW_MS = 3 * 60 * 60 * 1000;

  test("a request made after a registration on a clock hours ahead, on a clock hours behind, issues a link", async () => {
    const email = `buyer-${randomUUID()}@example.com`;
    const { userId } = await createAccountService({
      db,
      now: () => new Date(Date.now() + SKEW_MS),
      logger: silentLogger,
    }).register({ email, password: PASSWORD, locale: "en" }, undefined);
    await createPasswordService({
      db,
      now: () => new Date(Date.now() - SKEW_MS),
      logger: silentLogger,
      limits: limitsFor("203.0.113.94"),
    }).requestReset(email, "en");

    await deliverResetRequests(db, email);

    expect(await db().passwordResetToken.count({ where: { userId } })).toBe(1);
  });
});

describe("a reset link's expiry is checked on Postgres's clock, not the web instance's", () => {
  // The link was issued on Postgres's clock (expiring 30 minutes after its request); the web
  // instance that redeems it runs hours off that clock.
  const SKEW_MS = 3 * 60 * 60 * 1000;
  const EXPIRES_AT = ISSUED_AT.getTime() + PASSWORD_RESET_TTL_MS;

  function redeemingService(webNow: number, databaseNow: number) {
    return createPasswordService({
      db,
      now: () => new Date(webNow),
      databaseClock: async () => new Date(databaseNow),
      logger: silentLogger,
      limits: limitsFor("203.0.113.95"),
    });
  }

  test("a link redeems while Postgres's clock is inside its 30 minutes, with the web clock hours past them", async () => {
    const token = await userWithResetLink();

    const userId = await redeemingService(EXPIRES_AT + SKEW_MS, EXPIRES_AT - 1).reset(
      token,
      NEW_PASSWORD,
    );

    expect(await db().passwordResetToken.findMany({ where: { userId } })).toMatchObject([
      { usedAt: new Date(EXPIRES_AT + SKEW_MS) },
    ]);
  });

  test("a link is TOKEN_INVALID once Postgres's clock reaches its expiresAt, with the web clock hours before it", async () => {
    const token = await userWithResetLink();

    expect(
      await rejection(
        redeemingService(ISSUED_AT.getTime() - SKEW_MS, EXPIRES_AT).reset(token, NEW_PASSWORD),
      ),
    ).toBeInstanceOf(TokenInvalidError);
  });
});
