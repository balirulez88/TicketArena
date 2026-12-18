import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { setupTestDatabase, setupTestUpstash } from "@ticketarena/test-infra";
import { createTRPCClient, httpLink } from "@trpc/client";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { NextRequest, type NextResponse } from "next/server";
import superjson from "superjson";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { proxy } from "../../proxy";
import { SIGN_IN_RESERVATION_MS } from "../identity/account-limits";
import { issueSessionCookieValue } from "../identity/identity";
import { createWebLogger, logProcedureError } from "../logger";
import { refusedUrl } from "../testing/fake-upstash";
import { rejectionOf, WIRE_URL } from "../testing/wire-client";
import {
  type ContextRequest,
  createContextServices,
  createTRPCContextFactory,
  lazyBooking,
  type RequestContext,
} from "../trpc";
import { type AppRouter, appRouter } from "./_app";

// Seam 1: the account procedures over the wire, through the real proxy and the real context
// factory, so the `ta_auth` cookie is read from the Cookie header the proxy forwards and written to
// the response's Set-Cookie headers exactly as in the app. Only the clock (Date) is replaced, where
// a test says so. The rate limits run on the real (test) Upstash store, on a fresh key namespace per
// test, so one test's attempts never count against another's.

const SESSION_SECRET = "s".repeat(32);
const PASSWORD = "correct horse battery staple";
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

const database = setupTestDatabase();
const upstash = setupTestUpstash();
const booking = lazyBooking(() => ({ DATABASE_URL: database.url, DATABASE_DRIVER: "pg" }));

/** Every line the app logger wrote during the test, after redaction. */
let logLines: string[] = [];
const logger = createWebLogger(
  new Writable({
    write(chunk, _encoding, done) {
      logLines.push(String(chunk));
      done();
    },
  }),
);
type Env = Readonly<Record<string, string | undefined>>;

/** A Vercel deployment whose rate limits live in the test Upstash store. */
const deployed = (): Env => ({
  VERCEL: "1",
  UPSTASH_REDIS_REST_URL: upstash.url,
  UPSTASH_REDIS_REST_TOKEN: upstash.token,
});

type ContextFactory = (request: ContextRequest) => Promise<RequestContext>;

function contextFactory(env: Env, rateLimitPrefix: string): ContextFactory {
  return createTRPCContextFactory(
    booking,
    createContextServices({ readEnv: () => env, logger, rateLimitPrefix }),
  );
}

let rateLimitPrefix = "";
/** The app every browser talks to; a test may swap it, e.g. for one whose store is down. */
let createContext: ContextFactory = () => Promise.reject(new Error("no context yet"));

beforeEach(() => {
  vi.stubEnv("SESSION_SECRET", SESSION_SECRET);
  logLines = [];
  rateLimitPrefix = `${upstash.prefix}${randomUUID()}:`;
  createContext = contextFactory(deployed(), rateLimitPrefix);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await booking.db().$disconnect();
});

interface SetCookie {
  readonly name: string;
  readonly value: string;
  readonly attributes: readonly string[];
}

function parseSetCookie(header: string): SetCookie {
  const [pair = "", ...attributes] = header.split(";").map((part) => part.trim());
  const separator = pair.indexOf("=");
  return { name: pair.slice(0, separator), value: pair.slice(separator + 1), attributes };
}

/**
 * The request headers the route handler sees after the proxy: Next.js forwards the proxy's
 * overrides as `x-middleware-request-<name>` headers, or the browser's own when it made none.
 */
function forwardedHeaders(sent: Headers, routed: Response): Headers {
  const overridden = routed.headers.get("x-middleware-override-headers");
  if (overridden === null) {
    return sent;
  }
  const headers = new Headers();
  for (const name of overridden.split(",").filter(Boolean)) {
    headers.set(name, routed.headers.get(`x-middleware-request-${name}`) ?? "");
  }
  return headers;
}

/** The browser keeps the device session the proxy issued, as it keeps any Set-Cookie. */
function keepIssuedDevice(jar: Map<string, string>, routed: NextResponse): void {
  const issued = routed.cookies.get("ta_session")?.value;
  if (issued !== undefined) {
    jar.set("ta_session", issued);
  }
}

/** What the browser sends: its cookies and, when given, its address as Vercel's proxy reports it. */
function sentHeaders(
  headers: HeadersInit | undefined,
  jar: Map<string, string>,
  address: string | undefined,
): Headers {
  const sent = new Headers(headers);
  sent.set("cookie", [...jar].map(([name, value]) => `${name}=${value}`).join("; "));
  if (address !== undefined) {
    sent.set("x-vercel-forwarded-for", address);
  }
  return sent;
}

/**
 * A browser: it keeps its cookies across calls the way a real one does, and remembers the
 * `ta_auth` Set-Cookie headers each call answered with.
 */
async function newBrowser(address?: string) {
  const jar = new Map<string, string>([
    ["ta_session", await issueSessionCookieValue(SESSION_SECRET)],
  ]);
  const authCookies: SetCookie[] = [];
  const client = createTRPCClient<AppRouter>({
    links: [
      httpLink({
        url: WIRE_URL,
        transformer: superjson,
        // The proxy, then the API route's handler, called directly so the response's Set-Cookie
        // headers are seen as a browser sees them; only the network is left out.
        fetch: async (input, init) => {
          const sent = sentHeaders(init?.headers, jar, address);
          const method = init?.method ?? "GET";
          const routed = await proxy(new NextRequest(input, { method, headers: sent }));
          keepIssuedDevice(jar, routed);
          const response = await fetchRequestHandler({
            endpoint: "/api/trpc",
            req: new Request(input, {
              method,
              headers: forwardedHeaders(sent, routed),
              ...(init?.body === undefined ? {} : { body: init.body }),
            }),
            router: appRouter,
            createContext: ({ req, resHeaders }) => createContext({ req, resHeaders }),
            onError: logProcedureError(logger),
          });
          for (const header of response.headers.getSetCookie()) {
            const cookie = parseSetCookie(header);
            if (cookie.name === "ta_auth") {
              authCookies.push(cookie);
              if (cookie.value === "" || cookie.attributes.includes("Max-Age=0")) {
                jar.delete("ta_auth");
              } else {
                jar.set("ta_auth", cookie.value);
              }
            }
          }
          return response;
        },
      }),
    ],
  });
  return {
    client,
    jar,
    deviceId: () => (jar.get("ta_session") ?? "").split(".")[0],
    authCookies,
    lastAuthCookie: () => authCookies.at(-1),
  };
}

const uniqueEmail = () => `buyer-${randomUUID()}@example.com`;

describe("account.register", () => {
  test("sets a fresh ta_auth cookie (httpOnly, Secure, SameSite=Lax, 30 days) and whoami reports the user unconfirmed", async () => {
    const browser = await newBrowser();
    const email = uniqueEmail();

    const registered = await browser.client.account.register.mutate({ email, password: PASSWORD });

    const cookie = browser.lastAuthCookie();
    expect(cookie?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookie?.attributes).toEqual(
      expect.arrayContaining(["Path=/", "HttpOnly", "Secure", "SameSite=Lax", "Max-Age=2592000"]),
    );
    expect(await browser.client.session.whoami.query()).toEqual({
      kind: "user",
      sessionId: browser.deviceId(),
      userId: registered.userId,
      email,
      emailVerified: false,
    });
  });

  test("stores the email normalized, so the same address in another case or spacing is refused as taken", async () => {
    const email = uniqueEmail();
    const first = await newBrowser();
    await first.client.account.register.mutate({
      email: `  ${email.toUpperCase()} `,
      password: PASSWORD,
    });
    expect(await first.client.session.whoami.query()).toMatchObject({ email });

    const second = await newBrowser();
    const refusal = await rejectionOf<AppRouter>(
      second.client.account.register.mutate({
        email: `\t${email.replace("buyer", "BUYER")}  `,
        password: "another password entirely",
      }),
    );

    expect(refusal.data).toMatchObject({ code: "CONFLICT", domainCode: "EMAIL_TAKEN" });
    expect(second.authCookies).toEqual([]);
    expect(await second.client.session.whoami.query()).toMatchObject({ kind: "guest" });
  });

  test.each([
    ["11 characters", "a".repeat(11)],
    ["129 characters", "a".repeat(129)],
  ])("refuses a password of %s naming the field", async (_label, password) => {
    const browser = await newBrowser();

    const refusal = await rejectionOf<AppRouter>(
      browser.client.account.register.mutate({ email: uniqueEmail(), password }),
    );

    expect(refusal.data?.code).toBe("BAD_REQUEST");
    expect(refusal.message).toContain("password");
    expect(browser.authCookies).toEqual([]);
  });

  test.each([
    ["12", 12],
    ["128", 128],
  ])("accepts a password of %s characters", async (_label, length) => {
    const browser = await newBrowser();

    await browser.client.account.register.mutate({
      email: uniqueEmail(),
      password: "p".repeat(length),
    });

    expect(await browser.client.session.whoami.query()).toMatchObject({ kind: "user" });
  });
});

describe("account.signIn", () => {
  test("issues a ta_auth different from every earlier one and revokes the session this browser presented", async () => {
    const email = uniqueEmail();
    const browser = await newBrowser();
    await browser.client.account.register.mutate({ email, password: PASSWORD });
    const registeredToken = browser.jar.get("ta_auth") ?? "";

    await browser.client.account.signIn.mutate({ email, password: PASSWORD });
    const firstSignIn = browser.jar.get("ta_auth") ?? "";
    await browser.client.account.signIn.mutate({
      email: ` ${email.toUpperCase()}`,
      password: PASSWORD,
    });
    const secondSignIn = browser.jar.get("ta_auth") ?? "";

    expect(new Set([registeredToken, firstSignIn, secondSignIn]).size).toBe(3);
    expect(await browser.client.session.whoami.query()).toMatchObject({ kind: "user", email });

    // The tokens this browser presented before are revoked, on any browser that replays them.
    for (const presented of [registeredToken, firstSignIn]) {
      const replay = await newBrowser();
      replay.jar.set("ta_auth", presented);
      expect(await replay.client.session.whoami.query()).toMatchObject({ kind: "guest" });
    }
  });

  test("a token planted in the browser before sign-in does not authenticate afterwards", async () => {
    const attacker = await newBrowser();
    await attacker.client.account.register.mutate({ email: uniqueEmail(), password: PASSWORD });
    const planted = attacker.jar.get("ta_auth") ?? "";

    const victimEmail = uniqueEmail();
    const victim = await newBrowser();
    await victim.client.account.register.mutate({ email: victimEmail, password: PASSWORD });
    victim.jar.set("ta_auth", planted);
    await victim.client.account.signIn.mutate({ email: victimEmail, password: PASSWORD });

    expect(victim.jar.get("ta_auth")).not.toBe(planted);
    expect(await victim.client.session.whoami.query()).toMatchObject({ email: victimEmail });
    expect(await attacker.client.session.whoami.query()).toMatchObject({ kind: "guest" });
  });

  test("a wrong password and an unknown email answer INVALID_CREDENTIALS identically and set no cookie", async () => {
    const email = uniqueEmail();
    const owner = await newBrowser();
    await owner.client.account.register.mutate({ email, password: PASSWORD });

    const browser = await newBrowser();
    const wrongPassword = await rejectionOf<AppRouter>(
      browser.client.account.signIn.mutate({ email, password: `${PASSWORD}!` }),
    );
    const unknownEmail = await rejectionOf<AppRouter>(
      browser.client.account.signIn.mutate({ email: uniqueEmail(), password: PASSWORD }),
    );

    expect(wrongPassword.data).toMatchObject({
      code: "UNAUTHORIZED",
      domainCode: "INVALID_CREDENTIALS",
    });
    expect({ message: unknownEmail.message, data: unknownEmail.data }).toEqual({
      message: wrongPassword.message,
      data: wrongPassword.data,
    });
    expect(browser.authCookies).toEqual([]);
    // The failed attempt leaves the owner's session alone.
    expect(await owner.client.session.whoami.query()).toMatchObject({ kind: "user", email });
  });
});

describe("ta_session alone authenticates nothing", () => {
  test("a valid ta_session with no ta_auth is a guest on its own device id", async () => {
    const browser = await newBrowser();

    expect(await browser.client.session.whoami.query()).toEqual({
      kind: "guest",
      sessionId: browser.deviceId(),
    });
  });

  test.each([
    ["an unknown token", "A".repeat(43)],
    ["a malformed token", "not a token"],
  ])("a valid ta_session with %s is a guest", async (_label, token) => {
    const browser = await newBrowser();
    browser.jar.set("ta_auth", token);

    expect(await browser.client.session.whoami.query()).toEqual({
      kind: "guest",
      sessionId: browser.deviceId(),
    });
  });

  test("an expired ta_auth is a guest: the session ends 30 days after sign-in, however often it is used", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const signedInAt = new Date("2027-01-01T10:00:00.000Z");
    vi.setSystemTime(signedInAt);
    const browser = await newBrowser();
    await browser.client.account.register.mutate({ email: uniqueEmail(), password: PASSWORD });

    vi.setSystemTime(signedInAt.getTime() + THIRTY_DAYS_MS - 1);
    expect(await browser.client.session.whoami.query()).toMatchObject({ kind: "user" });

    vi.setSystemTime(signedInAt.getTime() + THIRTY_DAYS_MS);
    expect(await browser.client.session.whoami.query()).toEqual({
      kind: "guest",
      sessionId: browser.deviceId(),
    });
  });

  test("a revoked ta_auth is a guest", async () => {
    const browser = await newBrowser();
    await browser.client.account.register.mutate({ email: uniqueEmail(), password: PASSWORD });
    const token = browser.jar.get("ta_auth") ?? "";
    await browser.client.account.signOut.mutate();

    browser.jar.set("ta_auth", token);

    expect(await browser.client.session.whoami.query()).toEqual({
      kind: "guest",
      sessionId: browser.deviceId(),
    });
  });
});

describe("ta_auth through the proxy, whatever the device cookie", () => {
  const device = {
    missing: (jar: Map<string, string>) => jar.delete("ta_session"),
    forged: async (jar: Map<string, string>) =>
      jar.set("ta_session", await issueSessionCookieValue("x".repeat(32))),
  };

  test.each(Object.entries(device))(
    "a live ta_auth with a %s ta_session is the user on the device the proxy issues",
    async (_case, spoil) => {
      const browser = await newBrowser();
      const email = uniqueEmail();
      const { userId } = await browser.client.account.register.mutate({
        email,
        password: PASSWORD,
      });
      const before = browser.deviceId();

      await spoil(browser.jar);
      const whoami = await browser.client.session.whoami.query();

      // The proxy issued a new device session, kept ta_auth on the forwarded request, and the
      // principal downstream uses the device id the browser now holds.
      expect(browser.deviceId()).toMatch(/^[0-9a-f]{32}$/);
      expect(browser.deviceId()).not.toBe(before);
      expect(whoami).toEqual({
        kind: "user",
        sessionId: browser.deviceId(),
        userId,
        email,
        emailVerified: false,
      });
    },
  );

  test.each(Object.entries(device))(
    "a revoked ta_auth with a %s ta_session is a guest on the device the proxy issues",
    async (_case, spoil) => {
      const browser = await newBrowser();
      await browser.client.account.register.mutate({ email: uniqueEmail(), password: PASSWORD });
      const token = browser.jar.get("ta_auth") ?? "";
      await browser.client.account.signOut.mutate();
      browser.jar.set("ta_auth", token);

      await spoil(browser.jar);

      expect(await browser.client.session.whoami.query()).toEqual({
        kind: "guest",
        sessionId: browser.deviceId(),
      });
      expect(browser.deviceId()).toMatch(/^[0-9a-f]{32}$/);
    },
  );
});

describe("account.signOut", () => {
  test("clears the cookie and the signed-out token is never accepted again, while the user's other sessions keep working", async () => {
    const email = uniqueEmail();
    const laptop = await newBrowser();
    await laptop.client.account.register.mutate({ email, password: PASSWORD });
    const phone = await newBrowser();
    await phone.client.account.signIn.mutate({ email, password: PASSWORD });
    const signedOut = laptop.jar.get("ta_auth") ?? "";

    await laptop.client.account.signOut.mutate();

    expect(laptop.lastAuthCookie()).toMatchObject({ name: "ta_auth", value: "" });
    expect(laptop.lastAuthCookie()?.attributes).toEqual(
      expect.arrayContaining(["Path=/", "HttpOnly", "Secure", "SameSite=Lax", "Max-Age=0"]),
    );
    expect(await laptop.client.session.whoami.query()).toMatchObject({ kind: "guest" });
    for (let replay = 0; replay < 2; replay += 1) {
      const thief = await newBrowser();
      thief.jar.set("ta_auth", signedOut);
      expect(await thief.client.session.whoami.query()).toMatchObject({ kind: "guest" });
    }
    expect(await phone.client.session.whoami.query()).toMatchObject({ kind: "user", email });
  });

  test("signing out without a session is a harmless no-op", async () => {
    const browser = await newBrowser();

    await browser.client.account.signOut.mutate();

    expect(await browser.client.session.whoami.query()).toMatchObject({ kind: "guest" });
  });
});

describe("account logs", () => {
  test("no password, token or token hash appears in a log line of the account procedures", async () => {
    const email = uniqueEmail();
    const browser = await newBrowser();
    await browser.client.account.register.mutate({ email, password: PASSWORD });
    const registered = browser.jar.get("ta_auth") ?? "";
    await rejectionOf(browser.client.account.register.mutate({ email, password: PASSWORD }));
    await rejectionOf(
      browser.client.account.register.mutate({ email: uniqueEmail(), password: "too short" }),
    );
    await rejectionOf(
      browser.client.account.signIn.mutate({ email, password: "wrong password here" }),
    );
    await browser.client.account.signIn.mutate({ email, password: PASSWORD });
    const signedIn = browser.jar.get("ta_auth") ?? "";
    await browser.client.account.signOut.mutate();

    const sha256 = async (token: string) =>
      Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))).toString(
        "hex",
      );
    const secrets = [
      PASSWORD,
      "too short",
      "wrong password here",
      registered,
      signedIn,
      await sha256(registered),
      await sha256(signedIn),
    ];
    const log = logLines.join("");

    // The procedures do log (the refusals at least), so the check below is not vacuous.
    expect(logLines.length).toBeGreaterThan(0);
    expect(secrets.filter((secret) => log.includes(secret))).toEqual([]);
    expect(log).not.toContain("$argon2id$");
    expect(log).not.toContain(email);
  });
});

/**
 * Takes an ACCESS EXCLUSIVE lock on the users table, so any account read waits until `release`.
 * `taken` settles once the lock is held; `held` once it is let go.
 */
function lockUsersTable(): { taken: Promise<void>; release: () => void; held: Promise<void> } {
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let lockTaken = (): void => undefined;
  const taken = new Promise<void>((resolve) => {
    lockTaken = resolve;
  });
  const held = booking.db().$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe('LOCK TABLE "identity"."users" IN ACCESS EXCLUSIVE MODE');
      lockTaken();
      await released;
    },
    { timeout: 60_000 },
  );
  return { taken, release, held };
}

/** Waits until a session of the test database waits on a lock. */
async function waitForLockWaiter(): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    const [row] = await booking.db().$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if ((row?.waiting ?? 0) > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("no sign-in waited on the lock");
}

describe("rate limits", () => {
  const MINUTE_MS = 60_000;
  const START = new Date("2027-01-01T10:00:00.000Z");
  const at = (offsetMs: number) => vi.setSystemTime(START.getTime() + offsetMs);

  async function registered(address: string): Promise<string> {
    const email = uniqueEmail();
    await (await newBrowser(address)).client.account.register.mutate({ email, password: PASSWORD });
    return email;
  }

  test("the 21st failed sign-in from one IP within 15 minutes is RATE_LIMITED, even with the right password", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(0);
    const email = await registered("198.51.100.1");
    const attacker = await newBrowser("203.0.113.9");

    // Twenty different emails, so no single account's throttle is what refuses the 21st.
    for (let failure = 0; failure < 20; failure += 1) {
      at(failure * 30_000);
      const refusal = await rejectionOf<AppRouter>(
        attacker.client.account.signIn.mutate({ email: uniqueEmail(), password: PASSWORD }),
      );
      expect(refusal.data?.domainCode).toBe("INVALID_CREDENTIALS");
    }
    at(15 * MINUTE_MS - 1);
    const limited = await rejectionOf<AppRouter>(
      attacker.client.account.signIn.mutate({ email, password: PASSWORD }),
    );

    expect(limited.data).toMatchObject({ code: "TOO_MANY_REQUESTS", domainCode: "RATE_LIMITED" });
    expect(attacker.authCookies).toEqual([]);
    // Another address is not limited by this one's failures.
    await (await newBrowser("198.51.100.2")).client.account.signIn.mutate({
      email,
      password: PASSWORD,
    });
    // The window started with the first failure; once it has passed, the address may try again.
    at(15 * MINUTE_MS);
    await attacker.client.account.signIn.mutate({ email, password: PASSWORD });
    expect(await attacker.client.session.whoami.query()).toMatchObject({ kind: "user", email });
  });

  test("after 5 failures for one email: one attempt per minute from any IP, until 15 minutes pass without a failure", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(0);
    const email = await registered("198.51.100.1");
    const first = await newBrowser("203.0.113.10");
    const second = await newBrowser("2001:db8::10");
    const wrong = { email, password: `${PASSWORD}!` };

    for (let failure = 0; failure < 5; failure += 1) {
      at(failure * 1000);
      expect(
        (await rejectionOf<AppRouter>(first.client.account.signIn.mutate(wrong))).data?.domainCode,
      ).toBe("INVALID_CREDENTIALS");
    }
    const lastFailure = 4000;

    // Within the minute: refused from another address too, even with the right password.
    at(lastFailure + MINUTE_MS - 1);
    const limited = await rejectionOf<AppRouter>(
      second.client.account.signIn.mutate({ email, password: PASSWORD }),
    );
    expect(limited.data).toMatchObject({ code: "TOO_MANY_REQUESTS", domainCode: "RATE_LIMITED" });

    // A minute on: one attempt is let through (and fails), the next one is refused again.
    at(lastFailure + MINUTE_MS);
    expect(
      (await rejectionOf<AppRouter>(second.client.account.signIn.mutate(wrong))).data?.domainCode,
    ).toBe("INVALID_CREDENTIALS");
    expect(
      (
        await rejectionOf<AppRouter>(
          first.client.account.signIn.mutate({ email, password: PASSWORD }),
        )
      ).data?.domainCode,
    ).toBe("RATE_LIMITED");

    // Fifteen minutes after the last failure the throttle is gone: attempts follow each other freely.
    at(lastFailure + MINUTE_MS + 15 * MINUTE_MS);
    expect(
      (await rejectionOf<AppRouter>(first.client.account.signIn.mutate(wrong))).data?.domainCode,
    ).toBe("INVALID_CREDENTIALS");
    await second.client.account.signIn.mutate({ email, password: PASSWORD });
    expect(await second.client.session.whoami.query()).toMatchObject({ kind: "user", email });
  });

  /** Each attempt's answer: the domain code it was refused with. */
  async function domainCodesOf(attempts: readonly Promise<unknown>[]): Promise<string[]> {
    const refusals = await Promise.all(attempts.map((attempt) => rejectionOf<AppRouter>(attempt)));
    return refusals.map((refusal) => String(refusal.data?.domainCode));
  }

  const countOf = (codes: readonly string[], code: string) =>
    codes.filter((answer) => answer === code).length;

  test("30 concurrent failed sign-ins from one IP: at most 20 reach the password check, the rest are RATE_LIMITED", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(0);
    const attacker = await newBrowser("203.0.113.20");

    // Different emails, so only the address limit can refuse; all race the same window start.
    const codes = await domainCodesOf(
      Array.from({ length: 30 }, () =>
        attacker.client.account.signIn.mutate({ email: uniqueEmail(), password: PASSWORD }),
      ),
    );

    expect([...new Set(codes)].sort()).toEqual(["INVALID_CREDENTIALS", "RATE_LIMITED"]);
    expect(countOf(codes, "INVALID_CREDENTIALS")).toBeLessThanOrEqual(20);
    // The races left no slot behind: the window is full and the next attempt is refused too.
    expect(
      (
        await rejectionOf<AppRouter>(
          attacker.client.account.signIn.mutate({ email: uniqueEmail(), password: PASSWORD }),
        )
      ).data?.domainCode,
    ).toBe("RATE_LIMITED");
  });

  test("30 concurrent failed sign-ins for one email from different IPs: at most 5 reach the password check", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(0);
    const email = await registered("198.51.100.1");
    const browsers = await Promise.all(
      Array.from({ length: 30 }, (_unused, index) => newBrowser(`203.0.113.${100 + index}`)),
    );

    const codes = await domainCodesOf(
      browsers.map((browser) =>
        browser.client.account.signIn.mutate({ email, password: `${PASSWORD}!` }),
      ),
    );

    expect([...new Set(codes)].sort()).toEqual(["INVALID_CREDENTIALS", "RATE_LIMITED"]);
    expect(countOf(codes, "INVALID_CREDENTIALS")).toBeLessThanOrEqual(5);
  });

  test("a sign-in that succeeds gives its reserved attempt back to the address", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(0);
    const email = await registered("198.51.100.1");
    const browser = await newBrowser("203.0.113.21");

    // Twenty right passwords in a row: none of them is counted or held against the address.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await browser.client.account.signIn.mutate({ email, password: PASSWORD });
    }
    for (let failure = 0; failure < 20; failure += 1) {
      expect(
        (
          await rejectionOf<AppRouter>(
            browser.client.account.signIn.mutate({ email: uniqueEmail(), password: PASSWORD }),
          )
        ).data?.domainCode,
      ).toBe("INVALID_CREDENTIALS");
    }
  });

  test("a successful sign-in while throttled uses up the minute: the next attempt is RATE_LIMITED", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(0);
    const email = await registered("198.51.100.1");
    const browser = await newBrowser("203.0.113.22");
    for (let failure = 0; failure < 5; failure += 1) {
      at(failure * 1000);
      await rejectionOf<AppRouter>(
        browser.client.account.signIn.mutate({ email, password: `${PASSWORD}!` }),
      );
    }

    at(4000 + MINUTE_MS);
    await browser.client.account.signIn.mutate({ email, password: PASSWORD });
    const next = await rejectionOf<AppRouter>(
      browser.client.account.signIn.mutate({ email, password: PASSWORD }),
    );

    expect(next.data).toMatchObject({ code: "TOO_MANY_REQUESTS", domainCode: "RATE_LIMITED" });
    at(4000 + 2 * MINUTE_MS);
    await browser.client.account.signIn.mutate({ email, password: PASSWORD });
  });

  test.each([
    ["the right password", PASSWORD],
    ["a wrong password", `${PASSWORD}!`],
  ])(
    "a sign-in with %s that outlives its reservation gets no verdict and no session",
    async (_case, password) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      at(0);
      const email = await registered("198.51.100.1");
      const browser = await newBrowser("203.0.113.23");

      // The password check waits on a lock past the reservation bound; meanwhile the reservation
      // has expired and the limiter has let others take its place.
      const lock = lockUsersTable();
      await lock.taken;
      const attempt = rejectionOf<AppRouter>(
        browser.client.account.signIn.mutate({ email, password }),
      );
      await waitForLockWaiter();
      at(SIGN_IN_RESERVATION_MS);
      lock.release();
      await lock.held;

      const refusal = await attempt;
      expect(refusal.data?.code).toBe("SERVICE_UNAVAILABLE");
      expect(browser.authCookies).toEqual([]);
      expect(await browser.client.session.whoami.query()).toMatchObject({ kind: "guest" });
    },
  );

  test.each([
    ["the right password", PASSWORD],
    ["a wrong password", `${PASSWORD}!`],
  ])(
    "a throttled sign-in with %s that outlives its reservation leaves the limits as a wrong one would",
    async (_case, password) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      at(0);
      const email = await registered("198.51.100.1");
      const browser = await newBrowser("203.0.113.27");
      for (let failure = 0; failure < 5; failure += 1) {
        at(failure * 1000);
        await rejectionOf<AppRouter>(
          browser.client.account.signIn.mutate({ email, password: `${PASSWORD}!` }),
        );
      }

      // The minute's attempt starts at 64 s and its account read waits until 94 s.
      at(4000 + MINUTE_MS);
      const lock = lockUsersTable();
      await lock.taken;
      const attempt = rejectionOf<AppRouter>(
        browser.client.account.signIn.mutate({ email, password }),
      );
      await waitForLockWaiter();
      at(4000 + MINUTE_MS + SIGN_IN_RESERVATION_MS);
      lock.release();
      await lock.held;
      expect((await attempt).data?.code).toBe("SERVICE_UNAVAILABLE");

      // Whatever the password was, the next attempt meets the same limit and the same wait.
      const next = await rejectionOf<AppRouter>(
        browser.client.account.signIn.mutate({ email, password: PASSWORD }),
      );
      expect(next.data).toMatchObject({ domainCode: "RATE_LIMITED", retryAfterMs: MINUTE_MS });
      at(4000 + 2 * MINUTE_MS + SIGN_IN_RESERVATION_MS - 1);
      const stillLimited = await rejectionOf<AppRouter>(
        browser.client.account.signIn.mutate({ email, password: PASSWORD }),
      );
      expect(stillLimited.data?.domainCode).toBe("RATE_LIMITED");
      at(4000 + 2 * MINUTE_MS + SIGN_IN_RESERVATION_MS);
      await browser.client.account.signIn.mutate({ email, password: PASSWORD });
    },
  );

  test.each([
    ["the right password", PASSWORD],
    ["a wrong password", `${PASSWORD}!`],
  ])(
    "a signed-in browser's sign-in with %s that outlives its reservation leaves its session as it was",
    async (_case, password) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      at(0);
      const email = await registered("198.51.100.1");
      const browser = await newBrowser("203.0.113.25");
      await browser.client.account.register.mutate({ email: uniqueEmail(), password: PASSWORD });
      const before = await browser.client.session.whoami.query();
      if (before.kind !== "user") {
        throw new Error("the browser did not sign in");
      }
      const presented = browser.jar.get("ta_auth");

      // The lock is taken once the request has resolved its principal and reserved its attempt,
      // so it is the sign-in's own account read that waits past the reservation bound.
      const app = createContext;
      let lock: ReturnType<typeof lockUsersTable> | undefined;
      createContext = async (request) => {
        const ctx = await app(request);
        const limits = ctx.accountLimits;
        return {
          ...ctx,
          accountLimits: {
            beforeRegistration: (when) => limits.beforeRegistration(when),
            beforeResetRequest: (resetEmail, when) => limits.beforeResetRequest(resetEmail, when),
            beforePasswordReset: (when) => limits.beforePasswordReset(when),
            beforeSignIn: async (signInEmail, when) => {
              const reserved = await limits.beforeSignIn(signInEmail, when);
              lock = lockUsersTable();
              await lock.taken;
              return reserved;
            },
          },
        };
      };
      const attempt = rejectionOf<AppRouter>(
        browser.client.account.signIn.mutate({ email, password }),
      );
      await waitForLockWaiter();
      at(SIGN_IN_RESERVATION_MS);
      lock?.release();
      await lock?.held;
      const refusal = await attempt;
      createContext = app;

      expect(refusal.data?.code).toBe("SERVICE_UNAVAILABLE");
      expect(browser.authCookies.length).toBe(1);
      expect(browser.jar.get("ta_auth")).toBe(presented);
      // A second client presenting the same cookie sees the session it had before.
      const other = await newBrowser("203.0.113.26");
      other.jar.set("ta_auth", presented ?? "");
      expect(await other.client.session.whoami.query()).toMatchObject({
        kind: "user",
        userId: before.userId,
      });
    },
  );

  test("the 6th registration from one IP within an hour is RATE_LIMITED", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(0);
    const browser = await newBrowser("203.0.113.11");
    for (let registration = 0; registration < 5; registration += 1) {
      at(registration * MINUTE_MS);
      await browser.client.account.register.mutate({ email: uniqueEmail(), password: PASSWORD });
    }

    at(60 * MINUTE_MS - 1);
    const limited = await rejectionOf<AppRouter>(
      browser.client.account.register.mutate({ email: uniqueEmail(), password: PASSWORD }),
    );

    expect(limited.data).toMatchObject({ code: "TOO_MANY_REQUESTS", domainCode: "RATE_LIMITED" });
    await (await newBrowser("203.0.113.12")).client.account.register.mutate({
      email: uniqueEmail(),
      password: PASSWORD,
    });
    at(60 * MINUTE_MS);
    await browser.client.account.register.mutate({ email: uniqueEmail(), password: PASSWORD });
  });

  test.each([
    [
      "unreachable",
      async (): Promise<Env> => ({ ...deployed(), UPSTASH_REDIS_REST_URL: await refusedUrl() }),
    ],
    ["not configured", async (): Promise<Env> => ({ VERCEL: "1" })],
  ])(
    "while the rate-limit store is %s, sign-in and registration are refused and a signed-in session keeps working",
    async (_outage, outageEnv) => {
      const email = uniqueEmail();
      const browser = await newBrowser("203.0.113.13");
      const { userId } = await browser.client.account.register.mutate({
        email,
        password: PASSWORD,
      });

      createContext = contextFactory(await outageEnv(), rateLimitPrefix);
      const stranger = await newBrowser("203.0.113.14");
      const signIn = await rejectionOf<AppRouter>(
        stranger.client.account.signIn.mutate({ email, password: PASSWORD }),
      );
      const register = await rejectionOf<AppRouter>(
        stranger.client.account.register.mutate({ email: uniqueEmail(), password: PASSWORD }),
      );

      expect(signIn.data?.code).toBe("SERVICE_UNAVAILABLE");
      expect(register.data?.code).toBe("SERVICE_UNAVAILABLE");
      expect(stranger.authCookies).toEqual([]);
      expect(await browser.client.session.whoami.query()).toMatchObject({
        kind: "user",
        userId,
        email,
      });
    },
  );
});
