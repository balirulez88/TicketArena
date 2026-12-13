import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { renderLocale } from "./i18n/locale-routing";
import { proxy } from "./proxy";
import { issueAdminCookieValue } from "./server/identity/admin-session";
import { issueSessionCookieValue } from "./server/identity/identity";
import { type ContextRequest, createTRPCContext } from "./server/trpc";

const SESSION_COOKIE = "ta_session";
const SEVEN_DAYS_IN_SECONDS = 7 * 24 * 60 * 60;
// A public page as the browser requests it: every public page is under a locale prefix.
const PAGE = "https://ticketarena.example/en";

beforeEach(() => {
  vi.stubEnv("DATABASE_URL", "postgresql://user:pass@db.example.com/ticketarena?sslmode=require");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://example.upstash.io");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "token");
  vi.stubEnv("SESSION_SECRET", "s".repeat(32));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("proxy session issuing", () => {
  test("a first visit receives a signed, httpOnly, Secure, SameSite=Lax ta_session cookie valid for 7 days", async () => {
    const response = await proxy(new NextRequest(PAGE));

    const cookie = response.cookies.get(SESSION_COOKIE);
    expect(cookie?.value).toBeTruthy();
    expect(cookie).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      maxAge: SEVEN_DAYS_IN_SECONDS,
    });
  });

  test("two first visits receive different sessions", async () => {
    const first = await proxy(new NextRequest(PAGE));
    const second = await proxy(new NextRequest(PAGE));

    expect(first.cookies.get(SESSION_COOKIE)?.value).not.toBe(
      second.cookies.get(SESSION_COOKIE)?.value,
    );
  });

  test("a validly signed cookie is kept: no new session is issued", async () => {
    const value = await issueSessionCookieValue("s".repeat(32));
    const request = new NextRequest(PAGE, {
      headers: { cookie: `${SESSION_COOKIE}=${value}` },
    });

    const response = await proxy(request);

    expect(response.cookies.get(SESSION_COOKIE)).toBeUndefined();
  });

  test("a cookie with an invalid signature is replaced by a new session", async () => {
    const forged = await issueSessionCookieValue("x".repeat(32));
    const request = new NextRequest(PAGE, {
      headers: { cookie: `${SESSION_COOKIE}=${forged}` },
    });

    const response = await proxy(request);

    const reissued = response.cookies.get(SESSION_COOKIE)?.value;
    expect(reissued).toBeTruthy();
    expect(reissued).not.toBe(forged);
  });
});

// Next forwards request-header overrides downstream as `x-middleware-request-<name>` headers on
// the proxy response; this is how the route handler's request sees what the proxy decided.
function downstreamRequest(original: NextRequest, response: Response): Request {
  const cookie = response.headers.get("x-middleware-request-cookie");
  return new Request(original.url, { headers: cookie ? { cookie } : {} });
}

/**
 * The headers the page renders with, as Next.js forwards them after the proxy: the overridden set
 * when the proxy sent one, otherwise the browser's own.
 */
function downstreamHeaders(original: NextRequest, response: Response): Headers {
  const overridden = response.headers.get("x-middleware-override-headers");
  if (overridden === null) {
    return new Headers(original.headers);
  }
  const headers = new Headers();
  for (const name of overridden.split(",").filter(Boolean)) {
    headers.set(name, response.headers.get(`x-middleware-request-${name}`) ?? "");
  }
  return headers;
}

/** The principal the tRPC context resolves for a request, as a procedure that needs it would. */
async function identify(request: ContextRequest) {
  const context = await createTRPCContext(request);
  return "principal" in context ? context.principal : context.identify();
}

describe("proxy and tRPC context agree on the first-visit session", () => {
  test("a cookie-less request resolves, downstream, to the session id of the issued cookie", async () => {
    const original = new NextRequest(PAGE);
    const response = await proxy(original);
    const issued = response.cookies.get(SESSION_COOKIE)?.value;

    const principal = await identify({
      req: downstreamRequest(original, response),
      resHeaders: new Headers(),
    });

    expect(issued).toBeTruthy();
    expect(principal.sessionId).toBe(issued?.split(".")[0]);
  });

  test("a request with an invalid signature resolves, downstream, to the reissued session", async () => {
    const forged = await issueSessionCookieValue("x".repeat(32));
    const original = new NextRequest(PAGE, {
      headers: { cookie: `${SESSION_COOKIE}=${forged}` },
    });
    const response = await proxy(original);
    const issued = response.cookies.get(SESSION_COOKIE)?.value;

    const principal = await identify({
      req: downstreamRequest(original, response),
      resHeaders: new Headers(),
    });

    expect(issued).toBeTruthy();
    expect(principal.sessionId).toBe(issued?.split(".")[0]);
    expect(principal.sessionId).not.toBe(forged.split(".")[0]);
  });
});

describe("proxy guards /admin", () => {
  const adminRequest = (path: string, cookie?: string) =>
    new NextRequest(`https://ticketarena.example${path}`, {
      headers: cookie ? { cookie: `ta_admin=${cookie}` } : {},
    });
  const redirectTarget = (response: Response) => response.headers.get("location");

  test.each(["/admin", "/admin/anything"])(
    "%s without an admin cookie redirects to the login page",
    async (path) => {
      const response = await proxy(adminRequest(path));

      expect(response.status).toBe(307);
      expect(redirectTarget(response)).toBe("https://ticketarena.example/admin/login");
    },
  );

  test("an admin cookie signed with another secret redirects to the login page", async () => {
    const forged = await issueAdminCookieValue("x".repeat(32), new Date());

    const response = await proxy(adminRequest("/admin", forged));

    expect(redirectTarget(response)).toBe("https://ticketarena.example/admin/login");
  });

  test("an expired admin cookie redirects to the login page", async () => {
    const expired = await issueAdminCookieValue("s".repeat(32), new Date("2020-01-01T00:00:00Z"));

    const response = await proxy(adminRequest("/admin", expired));

    expect(redirectTarget(response)).toBe("https://ticketarena.example/admin/login");
  });

  test("a valid admin cookie reaches /admin", async () => {
    const valid = await issueAdminCookieValue("s".repeat(32), new Date());

    const response = await proxy(adminRequest("/admin", valid));

    expect(redirectTarget(response)).toBeNull();
  });

  test("the login page is reachable without an admin cookie", async () => {
    const response = await proxy(adminRequest("/admin/login"));

    expect(redirectTarget(response)).toBeNull();
  });

  test("a path that only starts with the letters admin is not guarded", async () => {
    const response = await proxy(adminRequest("/administrators"));

    // Not an admin page, so it is a public path: locale routing sends it under /en, not to login.
    expect(redirectTarget(response)).not.toBe("https://ticketarena.example/admin/login");
    expect(redirectTarget(response)).toBe("https://ticketarena.example/en/administrators");
  });
});

describe("proxy locale routing", () => {
  const LOCALE_HEADER = "x-middleware-request-x-ticketarena-locale";
  const redirectTarget = (response: Response) => response.headers.get("location");

  test.each([
    ["/", "/en"],
    ["/events", "/en/events"],
    [
      "/events/00000000-0000-4000-8000-000000000001",
      "/en/events/00000000-0000-4000-8000-000000000001",
    ],
    [
      "/orders/00000000-0000-4000-8000-000000000002",
      "/en/orders/00000000-0000-4000-8000-000000000002",
    ],
    ["/events?from=home&page=2", "/en/events?from=home&page=2"],
  ])(
    "%s redirects to the English page %s, keeping the path and the query",
    async (path, target) => {
      const response = await proxy(new NextRequest(`https://ticketarena.example${path}`));

      expect(response.status).toBe(307);
      expect(redirectTarget(response)).toBe(`https://ticketarena.example${target}`);
    },
  );

  test("a browser preferring Hungarian is still sent to English: the URL alone names the language", async () => {
    const response = await proxy(
      new NextRequest("https://ticketarena.example/events", {
        headers: { "accept-language": "hu-HU,hu;q=0.9" },
      }),
    );

    expect(redirectTarget(response)).toBe("https://ticketarena.example/en/events");
    expect(response.cookies.get("NEXT_LOCALE")).toBeUndefined();
  });

  test.each([
    ["/en", "en"],
    ["/hu", "hu"],
    ["/hu/events/00000000-0000-4000-8000-000000000001", "hu"],
    ["/en/orders/00000000-0000-4000-8000-000000000002", "en"],
  ])("%s is served, rendering in its locale %s", async (path, locale) => {
    const response = await proxy(new NextRequest(`https://ticketarena.example${path}`));

    expect(redirectTarget(response)).toBeNull();
    expect(response.headers.get(LOCALE_HEADER)).toBe(locale);
  });

  test("a redirected first visit already carries the guest session", async () => {
    const response = await proxy(new NextRequest("https://ticketarena.example/events"));

    expect(response.status).toBe(307);
    expect(response.cookies.get(SESSION_COOKIE)?.value).toBeTruthy();
  });

  test("a first visit to a Hungarian page gets its session downstream next to its locale", async () => {
    const original = new NextRequest("https://ticketarena.example/hu/events");
    const response = await proxy(original);
    const issued = response.cookies.get(SESSION_COOKIE)?.value;

    const principal = await identify({
      req: downstreamRequest(original, response),
      resHeaders: new Headers(),
    });

    expect(response.headers.get(LOCALE_HEADER)).toBe("hu");
    expect(principal.sessionId).toBe(issued?.split(".")[0]);
  });

  test.each(["/api/trpc/health.check", "/api/seat-map/stream", "/api/admin/login", "/admin/login"])(
    "%s stays outside the locale routing: no redirect, no locale",
    async (path) => {
      const response = await proxy(new NextRequest(`https://ticketarena.example${path}`));

      expect(redirectTarget(response)).toBeNull();
      expect(response.headers.get(LOCALE_HEADER)).toBeNull();
      expect(response.cookies.get(SESSION_COOKIE)?.value).toBeTruthy();
    },
  );

  test("an unknown locale prefix is sent under English, where no page answers it", async () => {
    const response = await proxy(new NextRequest("https://ticketarena.example/de/events"));

    expect(redirectTarget(response)).toBe("https://ticketarena.example/en/de/events");
  });

  test("a file path is not a page and is not sent under a locale", async () => {
    const response = await proxy(new NextRequest("https://ticketarena.example/robots.txt"));

    expect(redirectTarget(response)).toBeNull();
    expect(response.headers.get(LOCALE_HEADER)).toBeNull();
  });

  test("a locale named by the client is ignored: the path alone decides", async () => {
    const headers = { "x-ticketarena-locale": "hu" };
    const page = await proxy(new NextRequest("https://ticketarena.example/en", { headers }));
    const admin = await proxy(
      new NextRequest("https://ticketarena.example/admin/login", { headers }),
    );

    expect(page.headers.get(LOCALE_HEADER)).toBe("en");
    expect(admin.headers.get("x-middleware-override-headers")).not.toContain(
      "x-ticketarena-locale",
    );
  });

  test.each([
    ["/admin/login", "en"],
    ["/en/events", "en"],
    ["/hu/events", "hu"],
  ])(
    "next-intl's own locale header sent by the client does not reach the render of %s",
    async (path, locale) => {
      const session = await issueSessionCookieValue("s".repeat(32));
      const spoofed = locale === "hu" ? "en" : "hu";
      const original = new NextRequest(`https://ticketarena.example${path}`, {
        headers: { "X-NEXT-INTL-LOCALE": spoofed, cookie: `${SESSION_COOKIE}=${session}` },
      });
      const response = await proxy(original);
      const downstream = downstreamHeaders(original, response);

      expect(response.cookies.get(SESSION_COOKIE)).toBeUndefined();
      expect(downstream.has("x-next-intl-locale")).toBe(false);
      expect(renderLocale(downstream)).toBe(locale);
    },
  );

  test("the render takes its locale from the proxy's header alone, and English without one", () => {
    expect(renderLocale(new Headers({ "x-ticketarena-locale": "hu" }))).toBe("hu");
    expect(renderLocale(new Headers({ "x-next-intl-locale": "hu" }))).toBe("en");
    expect(renderLocale(new Headers({ "x-ticketarena-locale": "de" }))).toBe("en");
  });

  test("an admin with a valid cookie reaches /admin without a locale prefix", async () => {
    const valid = await issueAdminCookieValue("s".repeat(32), new Date());
    const response = await proxy(
      new NextRequest("https://ticketarena.example/admin", {
        headers: { cookie: `ta_admin=${valid}` },
      }),
    );

    expect(redirectTarget(response)).toBeNull();
    expect(response.headers.get(LOCALE_HEADER)).toBeNull();
  });
});

describe("proxy configuration", () => {
  test("an unrelated missing variable does not break page requests", async () => {
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");

    const response = await proxy(new NextRequest(PAGE));

    expect(response.cookies.get(SESSION_COOKIE)?.value).toBeTruthy();
  });

  test("a missing SESSION_SECRET fails naming the field", async () => {
    vi.stubEnv("SESSION_SECRET", "");

    await expect(proxy(new NextRequest(PAGE))).rejects.toThrow(/SESSION_SECRET/);
  });
});
