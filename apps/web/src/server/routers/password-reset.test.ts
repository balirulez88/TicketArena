import { randomUUID } from "node:crypto";
import {
  envelopeSchema,
  type Logger,
  userPasswordResetRequestedPayloadSchema,
} from "@ticketarena/contracts";
import { setupTestDatabase, setupTestUpstash } from "@ticketarena/test-infra";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { newCookieBrowser } from "../testing/cookie-browser";
import { refusedUrl } from "../testing/fake-upstash";
import { whileUserRowLocked } from "../testing/user-row-lock";
import { rejectionOf } from "../testing/wire-client";
import { createContextServices, createTRPCContextFactory, lazyBooking } from "../trpc";
import type { AppRouter } from "./_app";

// Seam 1: password reset, password change and sign-out everywhere over the wire. A reset request
// writes its link to the identity outbox, where a test reads it as the Notification service would
// (seam 3, in the worker, records the mail itself); the token is stored only as a hash. Real
// Postgres and Redis (Upstash REST) on a fresh key namespace per test; only the clock (Date) is
// replaced where a test says so.

const SESSION_SECRET = "s".repeat(32);
const PASSWORD = "correct horse battery staple";
const NEW_PASSWORD = "a brand new passphrase";
const MINUTE_MS = 60_000;
const RESET_TTL_MS = 30 * MINUTE_MS;

const database = setupTestDatabase();
const upstash = setupTestUpstash();
const booking = lazyBooking(() => ({ DATABASE_URL: database.url, DATABASE_DRIVER: "pg" }));
const db = () => booking.db();

let logLines: string[] = [];
const logger: Logger = {
  info: (fields, message) => logLines.push(JSON.stringify({ fields, message })),
  warn: (fields, message) => logLines.push(JSON.stringify({ fields, message })),
  error: (fields, message) => logLines.push(JSON.stringify({ fields, message })),
  child: () => logger,
};

type Env = Readonly<Record<string, string | undefined>>;

/** A Vercel deployment (so the client address is trusted) whose limits live in the test store. */
const deployed = (): Env => ({
  VERCEL: "1",
  UPSTASH_REDIS_REST_URL: upstash.url,
  UPSTASH_REDIS_REST_TOKEN: upstash.token,
});

let rateLimitPrefix = "";

beforeEach(() => {
  vi.stubEnv("SESSION_SECRET", SESSION_SECRET);
  rateLimitPrefix = `${upstash.prefix}${randomUUID()}:`;
  logLines = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await booking.db().$disconnect();
});

/** A server over this environment; each browser it opens may come from its own address. */
function server(env: Env = deployed()) {
  const services = createContextServices({ readEnv: () => env, logger, rateLimitPrefix });
  const createContext = createTRPCContextFactory(booking, services);
  return (address = "198.51.100.1") =>
    newCookieBrowser({ sessionSecret: SESSION_SECRET, createContext, logger, address });
}

type Browser = Awaited<ReturnType<ReturnType<typeof server>>>;

const uniqueEmail = () => `buyer-${randomUUID()}@example.com`;

const resetEnvelope = envelopeSchema(userPasswordResetRequestedPayloadSchema);

/** The user's `user.password_reset_requested` rows, oldest first, as their envelopes. */
async function resetsOf(userId: string) {
  const rows = await db().identityOutboxEvent.findMany({
    where: { aggregateId: userId, eventType: "user.password_reset_requested" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return rows.map((row) => ({ row, envelope: resetEnvelope.parse(row.payload) }));
}

/** The token of the user's latest reset link, read from the mail's event. */
async function latestResetToken(userId: string): Promise<string> {
  const latest = (await resetsOf(userId)).at(-1);
  return new URL(latest?.envelope.payload.link ?? "", "http://x").searchParams.get("token") ?? "";
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Buffer.from(digest).toString("hex");
}

async function registered(newBrowser: ReturnType<typeof server>) {
  const browser = await newBrowser();
  const email = uniqueEmail();
  const { userId } = await browser.client.account.register.mutate({ email, password: PASSWORD });
  return { browser, email, userId };
}

/** A further browser signed in to the account, as on another device. */
async function signedIn(newBrowser: ReturnType<typeof server>, email: string, password = PASSWORD) {
  const browser = await newBrowser();
  await browser.client.account.signIn.mutate({ email, password });
  return browser;
}

/** A browser that presents exactly this `ta_auth` token, as a thief holding a copy would. */
async function presenting(newBrowser: ReturnType<typeof server>, token: string): Promise<Browser> {
  const browser = await newBrowser();
  browser.jar.set("ta_auth", token);
  return browser;
}

/** `true` when a fresh browser can sign in to the account with this password. */
async function passwordWorks(
  newBrowser: ReturnType<typeof server>,
  email: string,
  password: string,
): Promise<boolean> {
  const browser = await newBrowser(`198.51.100.${Math.floor(Math.random() * 200) + 20}`);
  return browser.client.account.signIn.mutate({ email, password }).then(
    () => true,
    () => false,
  );
}

/** A stolen token is never accepted again: not by `whoami`, nor by a procedure that needs a user. */
async function expectNeverAccepted(newBrowser: ReturnType<typeof server>, token: string) {
  for (let replay = 0; replay < 2; replay += 1) {
    const thief = await presenting(newBrowser, token);
    expect(await thief.client.session.whoami.query()).toMatchObject({ kind: "guest" });
    const refusal = await rejectionOf<AppRouter>(
      thief.client.account.resendConfirmation.mutate({}),
    );
    expect(refusal.data).toMatchObject({ code: "UNAUTHORIZED", domainCode: "AUTH_REQUIRED" });
  }
}

function expectTokenInvalid(refusal: { readonly data?: unknown }) {
  expect(refusal.data).toMatchObject({ code: "BAD_REQUEST", domainCode: "TOKEN_INVALID" });
}

describe("account.requestPasswordReset", () => {
  test("answers identically for a known and an unknown email; only the known one writes exactly one user.password_reset_requested, storing only the token's hash, valid 30 minutes", async () => {
    const newBrowser = server();
    const { email, userId } = await registered(newBrowser);
    const outboxBefore = await db().identityOutboxEvent.count();
    const tokensBefore = await db().passwordResetToken.count();

    const unknown = await (await newBrowser()).client.account.requestPasswordReset.mutate({
      email: uniqueEmail(),
    });
    expect(await db().identityOutboxEvent.count()).toBe(outboxBefore);
    expect(await db().passwordResetToken.count()).toBe(tokensBefore);
    const known = await (await newBrowser()).client.account.requestPasswordReset.mutate({
      email: `  ${email.toUpperCase()} `,
    });

    expect(known).toEqual(unknown);
    const resets = await resetsOf(userId);
    expect(resets).toHaveLength(1);
    const [{ row, envelope }] = resets as [(typeof resets)[number]];
    expect(row).toMatchObject({
      aggregateType: "user",
      aggregateId: userId,
      eventType: "user.password_reset_requested",
      status: "PENDING",
    });
    expect(envelope).toMatchObject({
      id: row.id,
      type: "user.password_reset_requested",
      version: 1,
      causationId: null,
      payload: { userId, email },
    });
    expect(envelope.payload.link).toMatch(/^\/en\/reset-password\?token=[A-Za-z0-9_-]{43}$/);
    const token = await latestResetToken(userId);
    const stored = await db().passwordResetToken.findMany({ where: { userId } });
    expect(stored).toMatchObject([
      { tokenHash: await sha256(token), usedAt: null, invalidatedAt: null },
    ]);
    const [{ createdAt, expiresAt }] = stored as [(typeof stored)[number]];
    expect(expiresAt.getTime() - createdAt.getTime()).toBe(RESET_TTL_MS);
    expect(JSON.stringify(stored)).not.toContain(token);
  });

  test("links to the reset page in the request's language", async () => {
    const newBrowser = server();
    const { email, userId } = await registered(newBrowser);

    await (await newBrowser()).client.account.requestPasswordReset.mutate({ email, locale: "hu" });

    expect((await resetsOf(userId)).at(-1)?.envelope.payload.link).toMatch(
      /^\/hu\/reset-password\?token=/,
    );
  });

  test("the 4th request for one email within an hour is RATE_LIMITED, for a known and an unknown email alike; another email is unaffected", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2027-03-01T10:00:00.000Z").getTime();
    vi.setSystemTime(start);
    const newBrowser = server();
    const { email, userId } = await registered(newBrowser);
    const unknownEmail = uniqueEmail();

    for (const target of [email, unknownEmail]) {
      for (let request = 0; request < 3; request += 1) {
        vi.setSystemTime(start + request * MINUTE_MS);
        await (
          await newBrowser(`198.51.100.${10 + request}`)
        ).client.account.requestPasswordReset.mutate({
          email: target,
        });
      }
      vi.setSystemTime(start + 60 * MINUTE_MS - 1);
      const limited = await rejectionOf<AppRouter>(
        (await newBrowser("198.51.100.99")).client.account.requestPasswordReset.mutate({
          email: target,
        }),
      );
      expect(limited.data).toMatchObject({
        code: "TOO_MANY_REQUESTS",
        domainCode: "RATE_LIMITED",
      });
      expect(limited.data?.retryAfterMs).toBeGreaterThan(0);
    }
    expect(await resetsOf(userId)).toHaveLength(3);

    await (await newBrowser("198.51.100.99")).client.account.requestPasswordReset.mutate({
      email: uniqueEmail(),
    });
    vi.setSystemTime(start + 60 * MINUTE_MS);
    await (await newBrowser("198.51.100.99")).client.account.requestPasswordReset.mutate({ email });
    expect(await resetsOf(userId)).toHaveLength(4);
  });

  test("the 11th request from one IP within an hour is RATE_LIMITED; another IP is unaffected", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2027-03-02T10:00:00.000Z").getTime();
    vi.setSystemTime(start);
    const newBrowser = server();
    const browser = await newBrowser("203.0.113.40");
    for (let request = 0; request < 10; request += 1) {
      vi.setSystemTime(start + request * MINUTE_MS);
      await browser.client.account.requestPasswordReset.mutate({ email: uniqueEmail() });
    }

    vi.setSystemTime(start + 60 * MINUTE_MS - 1);
    const limited = await rejectionOf<AppRouter>(
      browser.client.account.requestPasswordReset.mutate({ email: uniqueEmail() }),
    );

    expect(limited.data).toMatchObject({ code: "TOO_MANY_REQUESTS", domainCode: "RATE_LIMITED" });
    await (await newBrowser("203.0.113.41")).client.account.requestPasswordReset.mutate({
      email: uniqueEmail(),
    });
    vi.setSystemTime(start + 60 * MINUTE_MS);
    await browser.client.account.requestPasswordReset.mutate({ email: uniqueEmail() });
  });

  test.each([
    [
      "unreachable",
      async (): Promise<Env> => ({ ...deployed(), UPSTASH_REDIS_REST_URL: await refusedUrl() }),
    ],
    ["not configured", async (): Promise<Env> => ({ VERCEL: "1" })],
  ])(
    "while the rate-limit store is %s, a reset request is refused without a domain code and writes nothing, while a signed-in session keeps working",
    async (_outage, outageEnv) => {
      const { browser, email, userId } = await registered(server());
      const down = server(await outageEnv());

      const refusal = await rejectionOf<AppRouter>(
        (await down()).client.account.requestPasswordReset.mutate({ email }),
      );

      expect(refusal.data?.code).toBe("SERVICE_UNAVAILABLE");
      expect(refusal.data?.domainCode).toBeUndefined();
      expect(await resetsOf(userId)).toEqual([]);
      const sameUser = await down();
      sameUser.jar.set("ta_auth", browser.jar.get("ta_auth") ?? "");
      expect(await sameUser.client.session.whoami.query()).toMatchObject({ kind: "user", userId });
    },
  );
});

describe("account.resetPassword", () => {
  test("a valid token sets the new password, and every earlier ta_auth of the user is never accepted again", async () => {
    const newBrowser = server();
    const { browser: laptop, email, userId } = await registered(newBrowser);
    const phone = await signedIn(newBrowser, email);
    const earlier = [laptop.jar.get("ta_auth") ?? "", phone.jar.get("ta_auth") ?? ""];
    await (await newBrowser()).client.account.requestPasswordReset.mutate({ email });

    const mailClient = await newBrowser();
    await mailClient.client.account.resetPassword.mutate({
      token: await latestResetToken(userId),
      password: NEW_PASSWORD,
    });

    expect(await passwordWorks(newBrowser, email, NEW_PASSWORD)).toBe(true);
    expect(await passwordWorks(newBrowser, email, PASSWORD)).toBe(false);
    expect(await laptop.client.session.whoami.query()).toMatchObject({ kind: "guest" });
    expect(await phone.client.session.whoami.query()).toMatchObject({ kind: "guest" });
    for (const token of earlier) {
      await expectNeverAccepted(newBrowser, token);
    }
  });

  test("a new password outside 12 to 128 characters is BAD_REQUEST naming the field, and the token stays usable", async () => {
    const newBrowser = server();
    const { email, userId } = await registered(newBrowser);
    await (await newBrowser()).client.account.requestPasswordReset.mutate({ email });
    const token = await latestResetToken(userId);
    const browser = await newBrowser();

    const refusal = await rejectionOf<AppRouter>(
      browser.client.account.resetPassword.mutate({ token, password: "short" }),
    );

    expect(refusal.data?.code).toBe("BAD_REQUEST");
    expect(refusal.message).toContain("password");
    await browser.client.account.resetPassword.mutate({ token, password: NEW_PASSWORD });
  });

  test("two concurrent redemptions of a valid, unused token: exactly one succeeds, the other is TOKEN_INVALID", async () => {
    const newBrowser = server();
    const { email, userId } = await registered(newBrowser);
    await (await newBrowser()).client.account.requestPasswordReset.mutate({ email });
    const token = await latestResetToken(userId);
    const [first, second] = [await newBrowser(), await newBrowser()];

    const outcomes = await Promise.allSettled([
      first.client.account.resetPassword.mutate({ token, password: NEW_PASSWORD }),
      second.client.account.resetPassword.mutate({ token, password: `${NEW_PASSWORD} two` }),
    ]);

    const won = outcomes.findIndex((outcome) => outcome.status === "fulfilled");
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const refused = outcomes.find((outcome) => outcome.status === "rejected");
    expectTokenInvalid(await rejectionOf<AppRouter>(Promise.reject(refused?.reason)));
    const winner = won === 0 ? NEW_PASSWORD : `${NEW_PASSWORD} two`;
    expect(await passwordWorks(newBrowser, email, winner)).toBe(true);
  });

  test("two concurrent redemptions of an already used token are both TOKEN_INVALID", async () => {
    const newBrowser = server();
    const { email, userId } = await registered(newBrowser);
    await (await newBrowser()).client.account.requestPasswordReset.mutate({ email });
    const token = await latestResetToken(userId);
    const browser = await newBrowser();
    await browser.client.account.resetPassword.mutate({ token, password: NEW_PASSWORD });

    const refusals = await Promise.all([
      rejectionOf<AppRouter>(
        browser.client.account.resetPassword.mutate({ token, password: `${NEW_PASSWORD} x` }),
      ),
      rejectionOf<AppRouter>(
        browser.client.account.resetPassword.mutate({ token, password: `${NEW_PASSWORD} y` }),
      ),
    ]);

    refusals.forEach(expectTokenInvalid);
    expect(await passwordWorks(newBrowser, email, NEW_PASSWORD)).toBe(true);
  });

  test("a token is valid until 30 minutes after it was issued; then two concurrent redemptions are both TOKEN_INVALID and the password stays", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const issuedAt = new Date("2027-03-03T10:00:00.000Z").getTime();
    vi.setSystemTime(issuedAt);
    const newBrowser = server();
    const valid = await registered(newBrowser);
    const expiring = await registered(newBrowser);
    for (const { email } of [valid, expiring]) {
      await (await newBrowser()).client.account.requestPasswordReset.mutate({ email });
    }

    vi.setSystemTime(issuedAt + RESET_TTL_MS - 1);
    await (await newBrowser()).client.account.resetPassword.mutate({
      token: await latestResetToken(valid.userId),
      password: NEW_PASSWORD,
    });

    vi.setSystemTime(issuedAt + RESET_TTL_MS);
    const token = await latestResetToken(expiring.userId);
    const browser = await newBrowser();
    const refusals = await Promise.all([
      rejectionOf<AppRouter>(
        browser.client.account.resetPassword.mutate({ token, password: NEW_PASSWORD }),
      ),
      rejectionOf<AppRouter>(
        browser.client.account.resetPassword.mutate({ token, password: NEW_PASSWORD }),
      ),
    ]);

    refusals.forEach(expectTokenInvalid);
    expect(await expiring.browser.client.session.whoami.query()).toMatchObject({ kind: "user" });
    expect(await passwordWorks(newBrowser, expiring.email, PASSWORD)).toBe(true);
  });

  test.each([
    ["an unknown token", "A".repeat(43)],
    ["a malformed token", "not a token"],
  ])("%s is TOKEN_INVALID", async (_label, token) => {
    const browser = await server()();

    expectTokenInvalid(
      await rejectionOf<AppRouter>(
        browser.client.account.resetPassword.mutate({ token, password: NEW_PASSWORD }),
      ),
    );
  });

  test("a confirmation token is not a reset token", async () => {
    const newBrowser = server();
    const { userId } = await registered(newBrowser);
    const confirmation = await db().identityOutboxEvent.findFirstOrThrow({
      where: { aggregateId: userId, eventType: "user.verification_requested" },
    });
    const link = (confirmation.payload as { payload: { link: string } }).payload.link;
    const token = new URL(link, "http://x").searchParams.get("token") ?? "";

    expectTokenInvalid(
      await rejectionOf<AppRouter>(
        (await newBrowser()).client.account.resetPassword.mutate({ token, password: NEW_PASSWORD }),
      ),
    );
  });
});

describe("a sign-in with the old password racing a reset", () => {
  /** The user's sessions that still authenticate. */
  const liveSessions = (userId: string) =>
    db().userSession.count({ where: { userId, revokedAt: null, expiresAt: { gt: new Date() } } });

  async function resetPending(newBrowser: ReturnType<typeof server>) {
    const account = await registered(newBrowser);
    await account.browser.client.account.signOut.mutate();
    await (await newBrowser()).client.account.requestPasswordReset.mutate({ email: account.email });
    return { ...account, token: await latestResetToken(account.userId) };
  }

  test("a sign-in verified before the reset committed, whose session would land after it, is INVALID_CREDENTIALS and leaves no session", async () => {
    const newBrowser = server();
    const { email, userId, token } = await resetPending(newBrowser);
    const [mailClient, signingIn] = [await newBrowser(), await newBrowser("198.51.100.200")];

    // The reset queues for the user row first, the sign-in (password already checked) second: when
    // the row is let go the reset commits, and only then can the sign-in write its session.
    const { reset, signIn } = await whileUserRowLocked(db, userId, async (enqueue) => ({
      reset: await enqueue(
        mailClient.client.account.resetPassword.mutate({ token, password: NEW_PASSWORD }),
      ),
      signIn: await enqueue(
        rejectionOf<AppRouter>(
          signingIn.client.account.signIn.mutate({ email, password: PASSWORD }),
        ),
      ),
    }));

    await reset();
    expect((await signIn()).data).toMatchObject({ domainCode: "INVALID_CREDENTIALS" });
    expect(signingIn.jar.has("ta_auth")).toBe(false);
    expect(await liveSessions(userId)).toBe(0);
  });

  test("a sign-in that commits just before the reset loses its session to the reset", async () => {
    const newBrowser = server();
    const { email, userId, token } = await resetPending(newBrowser);
    const [mailClient, signingIn] = [await newBrowser(), await newBrowser("198.51.100.201")];

    const { signIn, reset } = await whileUserRowLocked(db, userId, async (enqueue) => ({
      signIn: await enqueue(signingIn.client.account.signIn.mutate({ email, password: PASSWORD })),
      reset: await enqueue(
        mailClient.client.account.resetPassword.mutate({ token, password: NEW_PASSWORD }),
      ),
    }));

    await signIn();
    await reset();
    expect(await signingIn.client.session.whoami.query()).toMatchObject({ kind: "guest" });
    expect(await liveSessions(userId)).toBe(0);
  });
});

describe("two reset tokens A and B of one user", () => {
  async function twoTokens(newBrowser: ReturnType<typeof server>) {
    const account = await registered(newBrowser);
    await (await newBrowser()).client.account.requestPasswordReset.mutate({ email: account.email });
    const a = await latestResetToken(account.userId);
    await (await newBrowser()).client.account.requestPasswordReset.mutate({ email: account.email });
    const b = await latestResetToken(account.userId);
    expect(a).not.toBe(b);
    return { ...account, a, b };
  }

  test("after a reset with B, A is TOKEN_INVALID and the password stays B's", async () => {
    const newBrowser = server();
    const { email, a, b } = await twoTokens(newBrowser);
    const browser = await newBrowser();
    await browser.client.account.resetPassword.mutate({ token: b, password: NEW_PASSWORD });

    expectTokenInvalid(
      await rejectionOf<AppRouter>(
        browser.client.account.resetPassword.mutate({ token: a, password: `${NEW_PASSWORD} a` }),
      ),
    );

    expect(await passwordWorks(newBrowser, email, NEW_PASSWORD)).toBe(true);
    expect(await passwordWorks(newBrowser, email, `${NEW_PASSWORD} a`)).toBe(false);
  });

  test("after a password change, both are TOKEN_INVALID", async () => {
    const newBrowser = server();
    const { browser, email, a, b } = await twoTokens(newBrowser);
    await browser.client.account.changePassword.mutate({
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });

    for (const token of [a, b]) {
      expectTokenInvalid(
        await rejectionOf<AppRouter>(
          (await newBrowser()).client.account.resetPassword.mutate({
            token,
            password: `${NEW_PASSWORD} leaked`,
          }),
        ),
      );
    }
    expect(await passwordWorks(newBrowser, email, NEW_PASSWORD)).toBe(true);
  });

  test("concurrent redemptions of A and B: exactly one succeeds, the other is TOKEN_INVALID, and the password is the winner's", async () => {
    const newBrowser = server();
    const { email, a, b } = await twoTokens(newBrowser);
    const [first, second] = [await newBrowser(), await newBrowser()];

    const outcomes = await Promise.allSettled([
      first.client.account.resetPassword.mutate({ token: a, password: `${NEW_PASSWORD} a` }),
      second.client.account.resetPassword.mutate({ token: b, password: `${NEW_PASSWORD} b` }),
    ]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const refused = outcomes.find((outcome) => outcome.status === "rejected");
    expectTokenInvalid(await rejectionOf<AppRouter>(Promise.reject(refused?.reason)));
    const winner = outcomes[0]?.status === "fulfilled" ? "a" : "b";
    const loser = winner === "a" ? "b" : "a";
    expect(await passwordWorks(newBrowser, email, `${NEW_PASSWORD} ${winner}`)).toBe(true);
    expect(await passwordWorks(newBrowser, email, `${NEW_PASSWORD} ${loser}`)).toBe(false);
  });
});

describe("account.changePassword", () => {
  test("with the wrong current password it is refused and changes nothing", async () => {
    const newBrowser = server();
    const { browser, email } = await registered(newBrowser);
    const phone = await signedIn(newBrowser, email);

    const refusal = await rejectionOf<AppRouter>(
      browser.client.account.changePassword.mutate({
        currentPassword: "not the password at all",
        newPassword: NEW_PASSWORD,
      }),
    );

    expect(refusal.data).toMatchObject({ code: "FORBIDDEN", domainCode: "INVALID_CREDENTIALS" });
    expect(await browser.client.session.whoami.query()).toMatchObject({ kind: "user" });
    expect(await phone.client.session.whoami.query()).toMatchObject({ kind: "user" });
    expect(await passwordWorks(newBrowser, email, PASSWORD)).toBe(true);
    expect(await passwordWorks(newBrowser, email, NEW_PASSWORD)).toBe(false);
  });

  test("with the right one the current session keeps working and every other session of the user is never accepted again", async () => {
    const newBrowser = server();
    const { browser, email, userId } = await registered(newBrowser);
    const phone = await signedIn(newBrowser, email);
    const tablet = await signedIn(newBrowser, email);
    const current = browser.jar.get("ta_auth");
    const others = [phone.jar.get("ta_auth") ?? "", tablet.jar.get("ta_auth") ?? ""];

    await browser.client.account.changePassword.mutate({
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });

    expect(browser.jar.get("ta_auth")).toBe(current);
    expect(await browser.client.session.whoami.query()).toMatchObject({ kind: "user", userId });
    for (const token of others) {
      await expectNeverAccepted(newBrowser, token);
    }
    expect(await passwordWorks(newBrowser, email, NEW_PASSWORD)).toBe(true);
    expect(await passwordWorks(newBrowser, email, PASSWORD)).toBe(false);
  });

  test("a new password outside 12 to 128 characters is BAD_REQUEST naming the field", async () => {
    const { browser } = await registered(server());

    const refusal = await rejectionOf<AppRouter>(
      browser.client.account.changePassword.mutate({
        currentPassword: PASSWORD,
        newPassword: "x".repeat(129),
      }),
    );

    expect(refusal.data?.code).toBe("BAD_REQUEST");
    expect(refusal.message).toContain("newPassword");
  });

  test("a guest's change is AUTH_REQUIRED", async () => {
    const browser = await server()();

    const refusal = await rejectionOf<AppRouter>(
      browser.client.account.changePassword.mutate({
        currentPassword: PASSWORD,
        newPassword: NEW_PASSWORD,
      }),
    );

    expect(refusal.data).toMatchObject({ code: "UNAUTHORIZED", domainCode: "AUTH_REQUIRED" });
  });
});

describe("account.signOutEverywhere", () => {
  test("no ta_auth of the user is accepted afterwards, this browser's included, and the cookie is cleared", async () => {
    const newBrowser = server();
    const { browser, email } = await registered(newBrowser);
    const phone = await signedIn(newBrowser, email);
    const tokens = [browser.jar.get("ta_auth") ?? "", phone.jar.get("ta_auth") ?? ""];

    await browser.client.account.signOutEverywhere.mutate();

    expect(browser.jar.has("ta_auth")).toBe(false);
    expect(await browser.client.session.whoami.query()).toMatchObject({ kind: "guest" });
    expect(await phone.client.session.whoami.query()).toMatchObject({ kind: "guest" });
    for (const token of tokens) {
      await expectNeverAccepted(newBrowser, token);
    }
    expect(await passwordWorks(newBrowser, email, PASSWORD)).toBe(true);
  });

  test("another user's sessions keep working", async () => {
    const newBrowser = server();
    const { browser } = await registered(newBrowser);
    const other = await registered(newBrowser);

    await browser.client.account.signOutEverywhere.mutate();

    expect(await other.browser.client.session.whoami.query()).toMatchObject({ kind: "user" });
  });

  test("a guest's sign-out everywhere is AUTH_REQUIRED", async () => {
    const browser = await server()();

    const refusal = await rejectionOf<AppRouter>(browser.client.account.signOutEverywhere.mutate());

    expect(refusal.data).toMatchObject({ code: "UNAUTHORIZED", domainCode: "AUTH_REQUIRED" });
  });
});

describe("logs", () => {
  test("no password, reset token, its hash or link appears in a log line", async () => {
    const newBrowser = server();
    const { browser, email, userId } = await registered(newBrowser);
    await (await newBrowser()).client.account.requestPasswordReset.mutate({ email });
    const token = await latestResetToken(userId);
    await rejectionOf(
      browser.client.account.changePassword.mutate({
        currentPassword: "wrong wrong wrong",
        newPassword: NEW_PASSWORD,
      }),
    );
    await (await newBrowser()).client.account.resetPassword.mutate({
      token,
      password: NEW_PASSWORD,
    });
    await rejectionOf(
      (await newBrowser()).client.account.resetPassword.mutate({ token, password: NEW_PASSWORD }),
    );

    const log = logLines.join("");
    expect(logLines.length).toBeGreaterThan(0);
    for (const secret of [token, await sha256(token), NEW_PASSWORD, "wrong wrong wrong"]) {
      expect(log).not.toContain(secret);
    }
  });
});
