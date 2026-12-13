import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { setupTestDatabase } from "@ticketarena/test-infra";
import { createTRPCClient, httpLink } from "@trpc/client";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { NextRequest, type NextResponse } from "next/server";
import superjson from "superjson";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { proxy } from "../../proxy";
import { issueSessionCookieValue } from "../identity/identity";
import { createWebLogger, logProcedureError } from "../logger";
import { rejectionOf, WIRE_URL } from "../testing/wire-client";
import { createContextServices, createTRPCContextFactory, lazyBooking } from "../trpc";
import { type AppRouter, appRouter } from "./_app";

// Seam 1: the account procedures over the wire, through the real proxy and the real context
// factory, so the `ta_auth` cookie is read from the Cookie header the proxy forwards and written to
// the response's Set-Cookie headers exactly as in the app. Only the clock (Date) is replaced, where
// a test says so.

const SESSION_SECRET = "s".repeat(32);
const PASSWORD = "correct horse battery staple";
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

const database = setupTestDatabase();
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
const createContext = createTRPCContextFactory(
  booking,
  createContextServices({ readEnv: () => ({}), logger }),
);

beforeEach(() => {
  vi.stubEnv("SESSION_SECRET", SESSION_SECRET);
  logLines = [];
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

/**
 * A browser: it keeps its cookies across calls the way a real one does, and remembers the
 * `ta_auth` Set-Cookie headers each call answered with.
 */
async function newBrowser() {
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
          const sent = new Headers(init?.headers);
          sent.set("cookie", [...jar].map(([name, value]) => `${name}=${value}`).join("; "));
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
