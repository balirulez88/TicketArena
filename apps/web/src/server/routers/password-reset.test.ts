import { randomUUID } from "node:crypto";
import {
  envelopeSchema,
  type Logger,
  userPasswordResetRequestedPayloadSchema,
} from "@ticketarena/contracts";
import { setupTestDatabase, setupTestUpstash } from "@ticketarena/test-infra";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SIGN_IN_RESERVATION_MS } from "../identity/account-limits";
import { newCookieBrowser } from "../testing/cookie-browser";
import { refusedUrl } from "../testing/fake-upstash";
import { whileSessionRowLocked, whileUserRowLocked } from "../testing/user-row-lock";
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

  test("the per-email window slides: three requests at t0, +40 and +50 minutes; a 4th at +61 minutes is accepted, a 5th at +62 is RATE_LIMITED", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2027-03-04T10:00:00.000Z").getTime();
    const newBrowser = server();
    const email = uniqueEmail();
    const requestAt = async (minutes: number, address: string) => {
      vi.setSystemTime(t0 + minutes * MINUTE_MS);
      return (await newBrowser(address)).client.account.requestPasswordReset.mutate({ email });
    };

    await requestAt(0, "198.51.100.30");
    await requestAt(40, "198.51.100.31");
    await requestAt(50, "198.51.100.32");
    await requestAt(61, "198.51.100.33");
    const limited = await rejectionOf<AppRouter>(requestAt(62, "198.51.100.34"));

    expect(limited.data).toMatchObject({ code: "TOO_MANY_REQUESTS", domainCode: "RATE_LIMITED" });
    // The request at +40 minutes is the oldest left; it ages out at +100.
    expect(limited.data?.retryAfterMs).toBe(38 * MINUTE_MS);
  });

  test("the per-IP window slides: one request at t0 and nine at +50 minutes; an 11th at +61 minutes is accepted, a 12th at +62 is RATE_LIMITED", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2027-03-05T10:00:00.000Z").getTime();
    const browser = await server()("203.0.113.42");
    const requestAt = (minutes: number) => {
      vi.setSystemTime(t0 + minutes * MINUTE_MS);
      return browser.client.account.requestPasswordReset.mutate({ email: uniqueEmail() });
    };

    await requestAt(0);
    for (let request = 0; request < 9; request += 1) {
      await requestAt(50);
    }
    await requestAt(61);
    const limited = await rejectionOf<AppRouter>(requestAt(62));

    expect(limited.data).toMatchObject({ code: "TOO_MANY_REQUESTS", domainCode: "RATE_LIMITED" });
  });

  test("a known email whose request fails while it is processed answers as an unknown email, and the error is logged without the email, token or link", async () => {
    const newBrowser = server();
    const { email, userId } = await registered(newBrowser);
    const unknown = await (await newBrowser()).client.account.requestPasswordReset.mutate({
      email: uniqueEmail(),
    });
    // A real write failure in Postgres, on this user's reset link only.
    const failing = `fail_reset_${userId.replaceAll("-", "")}`;
    await db().$executeRawUnsafe(
      `CREATE FUNCTION ${failing}() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'injected write failure'; END $$`,
    );
    await db().$executeRawUnsafe(
      `CREATE TRIGGER ${failing} BEFORE INSERT ON "identity"."password_reset_tokens" FOR EACH ROW
       WHEN (NEW."userId" = '${userId}'::uuid) EXECUTE FUNCTION ${failing}()`,
    );
    logLines = [];
    try {
      const known = await (await newBrowser()).client.account.requestPasswordReset.mutate({
        email,
      });

      expect(known).toEqual(unknown);
    } finally {
      await db().$executeRawUnsafe(`DROP TRIGGER ${failing} ON "identity"."password_reset_tokens"`);
      await db().$executeRawUnsafe(`DROP FUNCTION ${failing}()`);
    }
    expect(await resetsOf(userId)).toEqual([]);
    const errors = logLines.filter((line) => line.includes("password reset link not issued"));
    expect(errors).toHaveLength(1);
    expect(errors.join("")).not.toContain(email);
    expect(errors.join("")).not.toContain("reset-password");
  });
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
    const [first, second] = [await newBrowser(), await newBrowser("198.51.100.2")];

    // Both redemptions passed the token check and wait on the user row before either may decide.
    const outcomes = await whileUserRowLocked(db, userId, async (enqueue) => ({
      won: await enqueue(
        first.client.account.resetPassword.mutate({ token, password: NEW_PASSWORD }),
      ),
      lost: await enqueue(
        rejectionOf<AppRouter>(
          second.client.account.resetPassword.mutate({ token, password: `${NEW_PASSWORD} two` }),
        ),
      ),
    }));

    await outcomes.won();
    expectTokenInvalid(await outcomes.lost());
    expect(await passwordWorks(newBrowser, email, NEW_PASSWORD)).toBe(true);
    expect(await passwordWorks(newBrowser, email, `${NEW_PASSWORD} two`)).toBe(false);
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

  test("the 11th redemption from one IP within 15 minutes is RATE_LIMITED, even with a valid token; another IP is unaffected", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2027-03-06T10:00:00.000Z").getTime();
    vi.setSystemTime(start);
    const newBrowser = server();
    const { email, userId } = await registered(newBrowser);
    await (await newBrowser()).client.account.requestPasswordReset.mutate({ email });
    const token = await latestResetToken(userId);
    const guesser = await newBrowser("203.0.113.50");
    for (let attempt = 0; attempt < 10; attempt += 1) {
      vi.setSystemTime(start + attempt * MINUTE_MS);
      expectTokenInvalid(
        await rejectionOf<AppRouter>(
          guesser.client.account.resetPassword.mutate({
            token: "A".repeat(43),
            password: NEW_PASSWORD,
          }),
        ),
      );
    }

    vi.setSystemTime(start + 15 * MINUTE_MS - 1);
    const limited = await rejectionOf<AppRouter>(
      guesser.client.account.resetPassword.mutate({ token, password: NEW_PASSWORD }),
    );

    expect(limited.data).toMatchObject({ code: "TOO_MANY_REQUESTS", domainCode: "RATE_LIMITED" });
    expect(limited.data?.retryAfterMs).toBe(1);
    await (await newBrowser("203.0.113.51")).client.account.resetPassword.mutate({
      token,
      password: NEW_PASSWORD,
    });
    expect(await passwordWorks(newBrowser, email, NEW_PASSWORD)).toBe(true);
  });

  test("while the rate-limit store is down a redemption is refused without a domain code, and the link stays usable", async () => {
    const up = server();
    const { email, userId } = await registered(up);
    await (await up()).client.account.requestPasswordReset.mutate({ email });
    const token = await latestResetToken(userId);
    const down = server({ ...deployed(), UPSTASH_REDIS_REST_URL: await refusedUrl() });

    const refusal = await rejectionOf<AppRouter>(
      (await down()).client.account.resetPassword.mutate({ token, password: NEW_PASSWORD }),
    );

    expect(refusal.data?.code).toBe("SERVICE_UNAVAILABLE");
    expect(refusal.data?.domainCode).toBeUndefined();
    await (await up()).client.account.resetPassword.mutate({ token, password: NEW_PASSWORD });
  });

  test("a browser signed in to the reset account loses its ta_auth; one signed in to another account keeps it", async () => {
    const newBrowser = server();
    const reset = await registered(newBrowser);
    const other = await registered(newBrowser);
    const otherCookie = other.browser.jar.get("ta_auth");
    await (await newBrowser()).client.account.requestPasswordReset.mutate({ email: reset.email });

    await other.browser.client.account.resetPassword.mutate({
      token: await latestResetToken(reset.userId),
      password: NEW_PASSWORD,
    });

    expect(other.browser.jar.get("ta_auth")).toBe(otherCookie);
    expect(await other.browser.client.session.whoami.query()).toMatchObject({
      kind: "user",
      userId: other.userId,
    });

    const own = await signedIn(newBrowser, reset.email, NEW_PASSWORD);
    await (await newBrowser()).client.account.requestPasswordReset.mutate({ email: reset.email });
    await own.client.account.resetPassword.mutate({
      token: await latestResetToken(reset.userId),
      password: `${NEW_PASSWORD} again`,
    });

    expect(own.jar.has("ta_auth")).toBe(false);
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
    const { email, userId, a, b } = await twoTokens(newBrowser);
    const [first, second] = [await newBrowser(), await newBrowser("198.51.100.2")];

    // A's redemption queues on the user row first, B's second: A commits, and B, deciding only
    // after it, finds its link invalidated.
    const outcomes = await whileUserRowLocked(db, userId, async (enqueue) => ({
      a: await enqueue(
        first.client.account.resetPassword.mutate({ token: a, password: `${NEW_PASSWORD} a` }),
      ),
      b: await enqueue(
        rejectionOf<AppRouter>(
          second.client.account.resetPassword.mutate({ token: b, password: `${NEW_PASSWORD} b` }),
        ),
      ),
    }));

    await outcomes.a();
    expectTokenInvalid(await outcomes.b());
    expect(await passwordWorks(newBrowser, email, `${NEW_PASSWORD} a`)).toBe(true);
    expect(await passwordWorks(newBrowser, email, `${NEW_PASSWORD} b`)).toBe(false);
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

  test("after five wrong current passwords a change within the minute is RATE_LIMITED, even with the right one; a minute after the last failure it is let through", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2027-03-07T10:00:00.000Z").getTime();
    vi.setSystemTime(start);
    const newBrowser = server();
    const { browser } = await registered(newBrowser);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const refusal = await rejectionOf<AppRouter>(
        browser.client.account.changePassword.mutate({
          currentPassword: "not the password at all",
          newPassword: NEW_PASSWORD,
        }),
      );
      expect(refusal.data).toMatchObject({ domainCode: "INVALID_CREDENTIALS" });
    }

    vi.setSystemTime(start + MINUTE_MS - 1);
    const limited = await rejectionOf<AppRouter>(
      browser.client.account.changePassword.mutate({
        currentPassword: PASSWORD,
        newPassword: NEW_PASSWORD,
      }),
    );

    expect(limited.data).toMatchObject({ code: "TOO_MANY_REQUESTS", domainCode: "RATE_LIMITED" });
    vi.setSystemTime(start + MINUTE_MS);
    await browser.client.account.changePassword.mutate({
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
  });

  test("while the rate-limit store is down a change is refused without a domain code and the password stays", async () => {
    const up = server();
    const { browser, email } = await registered(up);
    const down = await presenting(
      server({ ...deployed(), UPSTASH_REDIS_REST_URL: await refusedUrl() }),
      browser.jar.get("ta_auth") ?? "",
    );

    const refusal = await rejectionOf<AppRouter>(
      down.client.account.changePassword.mutate({
        currentPassword: PASSWORD,
        newPassword: NEW_PASSWORD,
      }),
    );

    expect(refusal.data?.code).toBe("SERVICE_UNAVAILABLE");
    expect(refusal.data?.domainCode).toBeUndefined();
    expect(await passwordWorks(up, email, PASSWORD)).toBe(true);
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

describe("a password change or sign-out everywhere queued behind another change of the account", () => {
  const changeTo = (browser: Browser, newPassword = `${NEW_PASSWORD} change`) =>
    rejectionOf<AppRouter>(
      browser.client.account.changePassword.mutate({ currentPassword: PASSWORD, newPassword }),
    );

  test("a change behind a sign-out of its own session is AUTH_REQUIRED and the password stays", async () => {
    const newBrowser = server();
    const { browser, email, userId } = await registered(newBrowser);
    const sameSession = await presenting(newBrowser, browser.jar.get("ta_auth") ?? "");

    const { signOut, change } = await whileUserRowLocked(db, userId, async (enqueue) => ({
      signOut: await enqueue(browser.client.account.signOut.mutate()),
      change: await enqueue(changeTo(sameSession)),
    }));

    await signOut();
    expect((await change()).data).toMatchObject({
      code: "UNAUTHORIZED",
      domainCode: "AUTH_REQUIRED",
    });
    expect(await passwordWorks(newBrowser, email, PASSWORD)).toBe(true);
    expect(await passwordWorks(newBrowser, email, `${NEW_PASSWORD} change`)).toBe(false);
  });

  test("a sign-out everywhere behind a sign-out of its own session is AUTH_REQUIRED and ends no other session", async () => {
    const newBrowser = server();
    const { browser, email, userId } = await registered(newBrowser);
    const phone = await signedIn(newBrowser, email);
    const sameSession = await presenting(newBrowser, browser.jar.get("ta_auth") ?? "");

    const { signOut, everywhere } = await whileUserRowLocked(db, userId, async (enqueue) => ({
      signOut: await enqueue(browser.client.account.signOut.mutate()),
      everywhere: await enqueue(
        rejectionOf<AppRouter>(sameSession.client.account.signOutEverywhere.mutate()),
      ),
    }));

    await signOut();
    expect((await everywhere()).data).toMatchObject({
      code: "UNAUTHORIZED",
      domainCode: "AUTH_REQUIRED",
    });
    expect(await phone.client.session.whoami.query()).toMatchObject({ kind: "user", userId });
  });

  test("a change behind a reset is INVALID_CREDENTIALS and the reset's password stays", async () => {
    const newBrowser = server();
    const { browser, email, userId } = await registered(newBrowser);
    await (await newBrowser()).client.account.requestPasswordReset.mutate({ email });
    const token = await latestResetToken(userId);
    const mailClient = await newBrowser();

    const { reset, change } = await whileUserRowLocked(db, userId, async (enqueue) => ({
      reset: await enqueue(
        mailClient.client.account.resetPassword.mutate({ token, password: NEW_PASSWORD }),
      ),
      change: await enqueue(changeTo(browser)),
    }));

    await reset();
    expect((await change()).data).toMatchObject({
      code: "FORBIDDEN",
      domainCode: "INVALID_CREDENTIALS",
    });
    expect(await passwordWorks(newBrowser, email, NEW_PASSWORD)).toBe(true);
    expect(await passwordWorks(newBrowser, email, `${NEW_PASSWORD} change`)).toBe(false);
  });

  test("a change behind a sign-out everywhere is AUTH_REQUIRED and the password stays", async () => {
    const newBrowser = server();
    const { browser, email, userId } = await registered(newBrowser);
    const phone = await signedIn(newBrowser, email);

    const { everywhere, change } = await whileUserRowLocked(db, userId, async (enqueue) => ({
      everywhere: await enqueue(phone.client.account.signOutEverywhere.mutate()),
      change: await enqueue(changeTo(browser)),
    }));

    await everywhere();
    expect((await change()).data).toMatchObject({
      code: "UNAUTHORIZED",
      domainCode: "AUTH_REQUIRED",
    });
    expect(await passwordWorks(newBrowser, email, PASSWORD)).toBe(true);
    expect(await passwordWorks(newBrowser, email, `${NEW_PASSWORD} change`)).toBe(false);
  });
});

describe("a password change or sign-out everywhere whose session expires while it waits for the session row", () => {
  /**
   * An account signed in on this browser and a phone, with an unused reset link, at a millisecond
   * before the browser's session ends.
   */
  async function aboutToExpire() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-08T10:00:00.000Z"));
    const newBrowser = server();
    const account = await registered(newBrowser);
    const phone = await signedIn(newBrowser, account.email);
    await (await newBrowser()).client.account.requestPasswordReset.mutate({
      email: account.email,
    });
    const tokenHash = await sha256(account.browser.jar.get("ta_auth") ?? "");
    const { expiresAt } = await db().userSession.findUniqueOrThrow({ where: { tokenHash } });
    const { passwordHash } = await db().user.findUniqueOrThrow({ where: { id: account.userId } });
    vi.setSystemTime(expiresAt.getTime() - 1);
    return { ...account, phone, tokenHash, expiresAt, passwordHash };
  }

  /** Nothing of the account changed: the password, the phone's session and the reset link. */
  async function expectUnchanged(
    userId: string,
    phone: Browser,
    passwordHash: string,
  ): Promise<void> {
    expect(await db().user.findUniqueOrThrow({ where: { id: userId } })).toMatchObject({
      passwordHash,
    });
    expect(
      await db().userSession.findUniqueOrThrow({
        where: { tokenHash: await sha256(phone.jar.get("ta_auth") ?? "") },
      }),
    ).toMatchObject({ revokedAt: null });
    expect(await db().passwordResetToken.findMany({ where: { userId } })).toMatchObject([
      { usedAt: null, invalidatedAt: null },
    ]);
  }

  test("a change queued while its session was live is AUTH_REQUIRED and changes nothing", async () => {
    const { browser, userId, phone, tokenHash, expiresAt, passwordHash } = await aboutToExpire();

    // The change holds the user's row and waits for its session's; the session ends meanwhile.
    const { change } = await whileSessionRowLocked(
      db,
      tokenHash,
      async (enqueue) => ({
        change: await enqueue(
          rejectionOf<AppRouter>(
            browser.client.account.changePassword.mutate({
              currentPassword: PASSWORD,
              newPassword: NEW_PASSWORD,
            }),
          ),
        ),
      }),
      () => vi.setSystemTime(expiresAt),
    );

    expect((await change()).data).toMatchObject({
      code: "UNAUTHORIZED",
      domainCode: "AUTH_REQUIRED",
    });
    await expectUnchanged(userId, phone, passwordHash);
  });

  test("a sign-out everywhere queued while its session was live is AUTH_REQUIRED and changes nothing", async () => {
    const { browser, userId, phone, tokenHash, expiresAt, passwordHash } = await aboutToExpire();

    const { everywhere } = await whileSessionRowLocked(
      db,
      tokenHash,
      async (enqueue) => ({
        everywhere: await enqueue(
          rejectionOf<AppRouter>(browser.client.account.signOutEverywhere.mutate()),
        ),
      }),
      () => vi.setSystemTime(expiresAt),
    );

    expect((await everywhere()).data).toMatchObject({
      code: "UNAUTHORIZED",
      domainCode: "AUTH_REQUIRED",
    });
    await expectUnchanged(userId, phone, passwordHash);
  });
});

describe("a password change that outlives its sign-in reservation", () => {
  test("with the right current password it is refused without a domain code, logged as lapsed, and changes nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2027-03-09T10:00:00.000Z").getTime();
    vi.setSystemTime(start);
    const newBrowser = server();
    const { browser, email, userId } = await registered(newBrowser);
    const phone = await signedIn(newBrowser, email);
    await (await newBrowser()).client.account.requestPasswordReset.mutate({ email });
    logLines = [];

    // Checked and hashed inside the reservation; its transaction may decide only after it ended.
    const { change } = await whileUserRowLocked(
      db,
      userId,
      async (enqueue) => ({
        change: await enqueue(
          rejectionOf<AppRouter>(
            browser.client.account.changePassword.mutate({
              currentPassword: PASSWORD,
              newPassword: NEW_PASSWORD,
            }),
          ),
        ),
      }),
      () => vi.setSystemTime(start + SIGN_IN_RESERVATION_MS),
    );

    const refusal = await change();
    expect(refusal.data?.code).toBe("SERVICE_UNAVAILABLE");
    expect(refusal.data?.domainCode).toBeUndefined();
    const log = logLines.join("\n");
    expect(log).toContain("password change refused: it outlived its sign-in reservation");
    expect(log).not.toContain("rate limiter is unavailable");
    expect(await phone.client.session.whoami.query()).toMatchObject({ kind: "user", userId });
    expect(await db().passwordResetToken.findMany({ where: { userId } })).toMatchObject([
      { usedAt: null, invalidatedAt: null },
    ]);
    expect(await passwordWorks(newBrowser, email, PASSWORD)).toBe(true);
    expect(await passwordWorks(newBrowser, email, NEW_PASSWORD)).toBe(false);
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
