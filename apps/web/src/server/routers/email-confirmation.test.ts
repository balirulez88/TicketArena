import { randomUUID } from "node:crypto";
import {
  envelopeSchema,
  type Logger,
  userVerificationRequestedPayloadSchema,
} from "@ticketarena/contracts";
import { setupTestDatabase, setupTestUpstash } from "@ticketarena/test-infra";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createResendLimit, type ResendLimitOptions } from "../identity/confirmation-resend-limit";
import { adminCaller } from "../testing/admin-caller";
import { newCookieBrowser } from "../testing/cookie-browser";
import { refusedUrl } from "../testing/fake-upstash";
import { rejectionOf } from "../testing/wire-client";
import { createContextServices, createTRPCContextFactory, lazyBooking } from "../trpc";
import type { AppRouter } from "./_app";

// Seam 1: email confirmation over the wire. Registration and resend write the confirmation link to
// the identity outbox, where a test reads it as the Notification service would; the token itself is
// stored only as a hash. Real Postgres and Redis (Upstash REST); only the clock (Date) is replaced
// where a test says so.

const SESSION_SECRET = "s".repeat(32);
const PASSWORD = "correct horse battery staple";
const DAY_MS = 24 * 60 * 60 * 1000;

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

let prefix = "";
/** The sign-in and registration limits' own namespace, so this file's many registrations never meet them. */
let accountLimitPrefix = "";

beforeEach(() => {
  vi.stubEnv("SESSION_SECRET", SESSION_SECRET);
  prefix = `${upstash.prefix}${randomUUID()}:`;
  accountLimitPrefix = `${upstash.prefix}${randomUUID()}:`;
  logLines = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await booking.db().$disconnect();
});

const upstashEnv = () => ({
  UPSTASH_REDIS_REST_URL: upstash.url,
  UPSTASH_REDIS_REST_TOKEN: upstash.token,
});

/** A server whose resend limit counts in this test's own keys of the real Redis. */
function server(
  options: ResendLimitOptions & { readonly env?: Record<string, string | undefined> } = {},
) {
  const { env = upstashEnv(), ...limits } = options;
  const config = { readEnv: () => env, logger };
  const services = {
    ...createContextServices({ ...config, rateLimitPrefix: accountLimitPrefix }),
    confirmationResendLimit: createResendLimit(config, { prefix, timeoutMs: 10_000, ...limits }),
  };
  const createContext = createTRPCContextFactory(booking, services);
  return () => newCookieBrowser({ sessionSecret: SESSION_SECRET, createContext, logger });
}

const uniqueEmail = () => `buyer-${randomUUID()}@example.com`;

const verificationEnvelope = envelopeSchema(userVerificationRequestedPayloadSchema);

/** The user's `user.verification_requested` rows, oldest first, as their envelopes. */
async function verificationsOf(userId: string) {
  const rows = await db().identityOutboxEvent.findMany({
    where: { aggregateId: userId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return rows.map((row) => ({ row, envelope: verificationEnvelope.parse(row.payload) }));
}

/** The token of the user's latest confirmation link, read from the mail's event. */
async function latestToken(userId: string): Promise<string> {
  const latest = (await verificationsOf(userId)).at(-1);
  return new URL(latest?.envelope.payload.link ?? "", "http://x").searchParams.get("token") ?? "";
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Buffer.from(digest).toString("hex");
}

async function registered(newBrowser: ReturnType<typeof server>, locale?: "en" | "hu") {
  const browser = await newBrowser();
  const email = uniqueEmail();
  const { userId } = await browser.client.account.register.mutate({
    email,
    password: PASSWORD,
    ...(locale === undefined ? {} : { locale }),
  });
  return { browser, email, userId };
}

/**
 * Holds a FOR UPDATE lock on the user's row until `release`. `taken` settles once the lock is held
 * and rejects if the holding transaction fails first; `held` settles when the transaction ends.
 */
function lockUserRow(userId: string): {
  taken: Promise<void>;
  release: () => void;
  held: Promise<void>;
} {
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let lockTaken = (): void => undefined;
  const signalled = new Promise<void>((resolve) => {
    lockTaken = resolve;
  });
  const held = db().$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "identity"."users" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      lockTaken();
      await released;
    },
    { timeout: 60_000 },
  );
  const endedFirst = held.then(() => {
    throw new Error("the user row lock ended before it was taken");
  });
  return { taken: Promise.race([signalled, endedFirst]), release, held };
}

/** Starts a request and returns it once it waits on the locked user row. */
type Enqueue = <T>(request: Promise<T>) => Promise<() => Promise<T>>;

/** Settles only if the request finishes, which a request queued on a held lock must not do. */
function finishedEarly(request: Promise<unknown>): Promise<never> {
  return request.then(
    () => {
      throw new Error("the request finished before it waited on the user row");
    },
    (error: unknown) => {
      throw new Error("the request failed before it waited on the user row", { cause: error });
    },
  );
}

/**
 * Locks the user's row, lets `queue` start requests that line up on it in order, runs
 * `beforeRelease`, then lets the row go. Every started request is watched from the moment it
 * starts, and the lock's transaction and all started requests are awaited together after the
 * release, so a failure in cleanup never hides the failure that ended the queue.
 */
async function whileUserRowLocked<R>(
  userId: string,
  queue: (enqueue: Enqueue) => Promise<R>,
  beforeRelease: () => void = () => undefined,
): Promise<R> {
  const lock = lockUserRow(userId);
  await lock.taken;
  const started: Promise<unknown>[] = [];
  const enqueue: Enqueue = async (request) => {
    started.push(request);
    await Promise.race([waitForLockWaiters(started.length), finishedEarly(request)]);
    return () => request;
  };
  let queued: R;
  try {
    queued = await queue(enqueue);
    beforeRelease();
  } catch (error) {
    lock.release();
    await Promise.allSettled([lock.held, ...started]);
    throw error;
  }
  lock.release();
  const [held] = await Promise.allSettled([lock.held, ...started]);
  if (held?.status === "rejected") {
    throw held.reason;
  }
  return queued;
}

/** Waits until this many sessions of the test database wait on a lock. */
async function waitForLockWaiters(count: number): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    const [row] = await db().$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if ((row?.waiting ?? 0) >= count) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`fewer than ${count} requests waited on a lock`);
}

describe("registration issues a confirmation link", () => {
  test("writes exactly one user.verification_requested to the identity outbox, with the address and the link, and stores only the token's hash, valid 24 hours", async () => {
    const { userId, email } = await registered(server());

    const verifications = await verificationsOf(userId);
    expect(verifications).toHaveLength(1);
    const [{ row, envelope }] = verifications as [(typeof verifications)[number]];
    expect(row).toMatchObject({
      aggregateType: "user",
      aggregateId: userId,
      eventType: "user.verification_requested",
      status: "PENDING",
    });
    expect(envelope).toMatchObject({
      id: row.id,
      type: "user.verification_requested",
      version: 1,
      causationId: null,
      payload: { userId, email },
    });
    expect(envelope.payload.link).toMatch(/^\/en\/confirm-email\?token=[A-Za-z0-9_-]{43}$/);

    const token = await latestToken(userId);
    const stored = await db().emailVerificationToken.findMany({ where: { userId } });
    expect(stored).toMatchObject([
      { tokenHash: await sha256(token), usedAt: null, invalidatedAt: null },
    ]);
    const [{ createdAt, expiresAt }] = stored as [(typeof stored)[number]];
    expect(expiresAt.getTime() - createdAt.getTime()).toBe(DAY_MS);
    expect(JSON.stringify(stored)).not.toContain(token);
  });

  test("links to the confirmation page in the registration's language", async () => {
    const { userId } = await registered(server(), "hu");

    const [verification] = await verificationsOf(userId);
    expect(verification?.envelope.payload.link).toMatch(/^\/hu\/confirm-email\?token=/);
  });

  test("a refused registration writes no confirmation", async () => {
    const newBrowser = server();
    const { email } = await registered(newBrowser);
    const before = await db().identityOutboxEvent.count();

    const second = await newBrowser();
    await rejectionOf(second.client.account.register.mutate({ email, password: PASSWORD }));

    expect(await db().identityOutboxEvent.count()).toBe(before);
  });
});

describe("account.confirmEmail", () => {
  test("redeeming a valid token confirms the email: session.whoami reports it confirmed", async () => {
    const newBrowser = server();
    const { browser, userId } = await registered(newBrowser);

    // The link may be opened in a browser that is not signed in.
    const mailClient = await newBrowser();
    await mailClient.client.account.confirmEmail.mutate({ token: await latestToken(userId) });

    expect(await browser.client.session.whoami.query()).toMatchObject({
      kind: "user",
      userId,
      emailVerified: true,
    });
    expect(
      (await db().user.findUniqueOrThrow({ where: { id: userId } })).emailVerifiedAt,
    ).toBeInstanceOf(Date);
  });

  test("two concurrent redemptions of a valid, unused token: exactly one succeeds, the other is TOKEN_INVALID", async () => {
    const newBrowser = server();
    const { browser, userId } = await registered(newBrowser);
    const token = await latestToken(userId);
    const [first, second] = [await newBrowser(), await newBrowser()];

    const outcomes = await Promise.allSettled([
      first.client.account.confirmEmail.mutate({ token }),
      second.client.account.confirmEmail.mutate({ token }),
    ]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const refused = outcomes.find((outcome) => outcome.status === "rejected");
    expect(await rejectionOf<AppRouter>(Promise.reject(refused?.reason))).toMatchObject({
      data: { code: "BAD_REQUEST", domainCode: "TOKEN_INVALID" },
    });
    expect(await browser.client.session.whoami.query()).toMatchObject({ emailVerified: true });
  });

  test("a confirmation that overlaps a resend for the same user waits for it, and the replaced link is TOKEN_INVALID", async () => {
    const newBrowser = server();
    const { browser, userId } = await registered(newBrowser);
    const token = await latestToken(userId);
    const elsewhere = await newBrowser();

    // The resend queues for the user row first and the confirmation second, so when the row is
    // let go the resend holds the user while the confirmation is mid-transaction: the overlap in
    // which locks taken in opposite orders would deadlock.
    const { resend, confirm } = await whileUserRowLocked(userId, async (enqueue) => ({
      resend: await enqueue(browser.client.account.resendConfirmation.mutate({})),
      confirm: await enqueue(
        rejectionOf<AppRouter>(elsewhere.client.account.confirmEmail.mutate({ token })),
      ),
    }));

    expect(await resend()).toEqual({ sent: true });
    expect((await confirm()).data).toMatchObject({
      code: "BAD_REQUEST",
      domainCode: "TOKEN_INVALID",
    });
    expect(await browser.client.session.whoami.query()).toMatchObject({ emailVerified: false });
    await elsewhere.client.account.confirmEmail.mutate({ token: await latestToken(userId) });
    expect(await browser.client.session.whoami.query()).toMatchObject({ emailVerified: true });
  });

  test("a link that expires while its confirmation waits for the user row is TOKEN_INVALID and stays unused", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const issuedAt = new Date("2027-01-01T10:00:00.000Z");
    vi.setSystemTime(issuedAt);
    const { browser, userId } = await registered(server());
    const token = await latestToken(userId);

    // Sent a millisecond before the link expires; the row it waits for is let go only after.
    vi.setSystemTime(issuedAt.getTime() + DAY_MS - 1);
    const { confirm } = await whileUserRowLocked(
      userId,
      async (enqueue) => ({
        confirm: await enqueue(
          rejectionOf<AppRouter>(browser.client.account.confirmEmail.mutate({ token })),
        ),
      }),
      () => vi.setSystemTime(issuedAt.getTime() + DAY_MS),
    );

    expect((await confirm()).data).toMatchObject({
      code: "BAD_REQUEST",
      domainCode: "TOKEN_INVALID",
    });
    expect(await db().emailVerificationToken.findMany({ where: { userId } })).toMatchObject([
      { usedAt: null },
    ]);
    expect(await browser.client.session.whoami.query()).toMatchObject({ emailVerified: false });
  });

  test("two concurrent redemptions of an already used token are both TOKEN_INVALID", async () => {
    const newBrowser = server();
    const { userId } = await registered(newBrowser);
    const token = await latestToken(userId);
    const browser = await newBrowser();
    await browser.client.account.confirmEmail.mutate({ token });

    const refusals = await Promise.all([
      rejectionOf<AppRouter>(browser.client.account.confirmEmail.mutate({ token })),
      rejectionOf<AppRouter>(browser.client.account.confirmEmail.mutate({ token })),
    ]);

    for (const refusal of refusals) {
      expect(refusal.data).toMatchObject({ code: "BAD_REQUEST", domainCode: "TOKEN_INVALID" });
    }
  });

  test("a token is valid until 24 hours after it was issued; then two concurrent redemptions are both TOKEN_INVALID and the email stays unconfirmed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const issuedAt = new Date("2027-02-01T10:00:00.000Z");
    vi.setSystemTime(issuedAt);
    const newBrowser = server();
    const expiring = await registered(newBrowser);
    const valid = await registered(newBrowser);

    vi.setSystemTime(issuedAt.getTime() + DAY_MS - 1);
    await valid.browser.client.account.confirmEmail.mutate({
      token: await latestToken(valid.userId),
    });

    vi.setSystemTime(issuedAt.getTime() + DAY_MS);
    const token = await latestToken(expiring.userId);
    const refusals = await Promise.all([
      rejectionOf<AppRouter>(expiring.browser.client.account.confirmEmail.mutate({ token })),
      rejectionOf<AppRouter>(expiring.browser.client.account.confirmEmail.mutate({ token })),
    ]);

    for (const refusal of refusals) {
      expect(refusal.data).toMatchObject({ code: "BAD_REQUEST", domainCode: "TOKEN_INVALID" });
    }
    expect(await expiring.browser.client.session.whoami.query()).toMatchObject({
      emailVerified: false,
    });
  });

  test.each([
    ["an unknown token", "A".repeat(43)],
    ["a malformed token", "not a token"],
  ])("%s is TOKEN_INVALID", async (_label, token) => {
    const browser = await server()();

    const refusal = await rejectionOf<AppRouter>(
      browser.client.account.confirmEmail.mutate({ token }),
    );

    expect(refusal.data).toMatchObject({ code: "BAD_REQUEST", domainCode: "TOKEN_INVALID" });
  });
});

describe("account.resendConfirmation", () => {
  test("a resend invalidates every earlier token of the user; only the newest link confirms", async () => {
    const newBrowser = server({ intervalMs: 50 });
    const { browser, userId } = await registered(newBrowser);
    const fromRegistration = await latestToken(userId);
    expect(await browser.client.account.resendConfirmation.mutate({})).toEqual({ sent: true });
    const fromFirstResend = await latestToken(userId);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await browser.client.account.resendConfirmation.mutate({})).toEqual({ sent: true });
    const newest = await latestToken(userId);

    expect(await verificationsOf(userId)).toHaveLength(3);
    expect(new Set([fromRegistration, fromFirstResend, newest]).size).toBe(3);
    for (const token of [fromRegistration, fromFirstResend]) {
      const refusal = await rejectionOf<AppRouter>(
        browser.client.account.confirmEmail.mutate({ token }),
      );
      expect(refusal.data).toMatchObject({ domainCode: "TOKEN_INVALID" });
    }
    await browser.client.account.confirmEmail.mutate({ token: newest });
    expect(await browser.client.session.whoami.query()).toMatchObject({ emailVerified: true });
  });

  test("a second resend within 60 seconds is RATE_LIMITED and sends nothing", async () => {
    const { browser, userId } = await registered(server());
    await browser.client.account.resendConfirmation.mutate({});
    const kept = await latestToken(userId);

    const refusal = await rejectionOf<AppRouter>(
      browser.client.account.resendConfirmation.mutate({}),
    );

    expect(refusal.data).toMatchObject({ code: "TOO_MANY_REQUESTS", domainCode: "RATE_LIMITED" });
    expect(refusal.data?.retryAfterMs).toBeGreaterThan(0);
    expect(refusal.data?.retryAfterMs).toBeLessThanOrEqual(60_000);
    expect(await verificationsOf(userId)).toHaveLength(2);
    // The refused resend invalidated nothing: the link sent before it still works.
    await browser.client.account.confirmEmail.mutate({ token: kept });
  });

  test("the sixth resend within 24 hours is RATE_LIMITED, however far apart they are", async () => {
    const { browser, userId } = await registered(server({ intervalMs: 50 }));
    for (let resend = 1; resend <= 5; resend += 1) {
      expect(await browser.client.account.resendConfirmation.mutate({})).toEqual({ sent: true });
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const refusal = await rejectionOf<AppRouter>(
      browser.client.account.resendConfirmation.mutate({}),
    );

    expect(refusal.data).toMatchObject({ code: "TOO_MANY_REQUESTS", domainCode: "RATE_LIMITED" });
    expect(await verificationsOf(userId)).toHaveLength(6);
  });

  test("the limit is per user: another user's resend is unaffected", async () => {
    const newBrowser = server();
    const first = await registered(newBrowser);
    const second = await registered(newBrowser);
    await first.browser.client.account.resendConfirmation.mutate({});

    expect(await second.browser.client.account.resendConfirmation.mutate({})).toEqual({
      sent: true,
    });
  });

  test("a resend for a confirmed user succeeds, sends nothing and uses up no limit", async () => {
    const { browser, userId } = await registered(server());
    await browser.client.account.confirmEmail.mutate({ token: await latestToken(userId) });

    expect(await browser.client.account.resendConfirmation.mutate({})).toEqual({ sent: false });
    expect(await browser.client.account.resendConfirmation.mutate({})).toEqual({ sent: false });

    expect(await verificationsOf(userId)).toHaveLength(1);
    expect(await upstash.command(["KEYS", `${prefix}*`])).toEqual([]);
  });

  test("a resend links to the page in the requested language", async () => {
    const { browser, userId } = await registered(server());

    await browser.client.account.resendConfirmation.mutate({ locale: "hu" });

    expect((await verificationsOf(userId)).at(-1)?.envelope.payload.link).toMatch(/^\/hu\//);
  });

  test("a guest's resend is AUTH_REQUIRED", async () => {
    const browser = await server()();

    const refusal = await rejectionOf<AppRouter>(
      browser.client.account.resendConfirmation.mutate({}),
    );

    expect(refusal.data).toMatchObject({ code: "UNAUTHORIZED", domainCode: "AUTH_REQUIRED" });
  });

  test("fails closed while the limiter's store is unreachable, sending nothing, while the signed-in session keeps working", async () => {
    const { browser, userId } = await registered(server());
    const unreachable = server({
      env: { UPSTASH_REDIS_REST_URL: await refusedUrl(), UPSTASH_REDIS_REST_TOKEN: "t" },
    });
    const sameUser = await unreachable();
    for (const [name, value] of browser.jar) {
      sameUser.jar.set(name, value);
    }

    const refusal = await rejectionOf<AppRouter>(
      sameUser.client.account.resendConfirmation.mutate({}),
    );

    expect(refusal.data).toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(await verificationsOf(userId)).toHaveLength(1);
    expect(await sameUser.client.session.whoami.query()).toMatchObject({ kind: "user", userId });
  });

  test("no token or link appears in a log line of registration, resend or confirmation", async () => {
    const { browser, userId } = await registered(server());
    const fromRegistration = await latestToken(userId);
    await browser.client.account.resendConfirmation.mutate({});
    await rejectionOf(browser.client.account.resendConfirmation.mutate({}));
    const resent = await latestToken(userId);
    await rejectionOf(browser.client.account.confirmEmail.mutate({ token: fromRegistration }));
    await browser.client.account.confirmEmail.mutate({ token: resent });

    const log = logLines.join("");
    expect(logLines.length).toBeGreaterThan(0);
    for (const secret of [fromRegistration, resent, await sha256(resent)]) {
      expect(log).not.toContain(secret);
    }
  });
});

describe("admin.feed", () => {
  test("shows the identity outbox's rows", async () => {
    const { userId } = await registered(server());
    const [verification] = await verificationsOf(userId);

    const page = await adminCaller(db, new Date()).admin.feed({ limit: 200 });

    expect(page.entries).toContainEqual(
      expect.objectContaining({
        id: verification?.row.id,
        service: "identity",
        eventType: "user.verification_requested",
        aggregateType: "user",
        aggregateId: userId,
        correlationId: verification?.envelope.correlationId,
        status: "PENDING",
      }),
    );
  });
});
