import { type NextRequest, NextResponse } from "next/server";
import { LOCALE_HEADER, NEXT_INTL_LOCALE_HEADER, routeLocale } from "./i18n/locale-routing";
import { parseSessionEnv } from "./server/env";
import { ADMIN_COOKIE, verifyAdminCookieValue } from "./server/identity/admin-session";
import {
  issueSessionCookieValue,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  verifySessionCookieValue,
} from "./server/identity/identity";

function withSessionCookie(source: Headers, value: string): Headers {
  const headers = new Headers(source);
  const others = (source.get("cookie") ?? "")
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair && !pair.startsWith(`${SESSION_COOKIE}=`));
  headers.set("cookie", [...others, `${SESSION_COOKIE}=${value}`].join("; "));
  return headers;
}

export const ADMIN_LOGIN_PATH = "/admin/login";

function isGuardedAdminPath(pathname: string): boolean {
  return (pathname === "/admin" || pathname.startsWith("/admin/")) && pathname !== ADMIN_LOGIN_PATH;
}

/**
 * Guards the admin pages, issues the guest session on first visit, then routes a public page by its
 * locale. A cookie that fails verification is replaced, never
 * trusted or repaired (ADR 0012). Known MVP limitation: clearing cookies yields a new session,
 * so per-session guest limits can be bypassed until authentication arrives in phase 2.
 */
export async function proxy(request: NextRequest): Promise<NextResponse> {
  const { SESSION_SECRET } = parseSessionEnv(process.env);

  // Page-level guard only: it keeps operators' pages away from visitors, but the data behind them
  // is protected by `adminProcedure`, which checks the same cookie on every call.
  if (
    isGuardedAdminPath(request.nextUrl.pathname) &&
    !(await verifyAdminCookieValue(
      SESSION_SECRET,
      request.cookies.get(ADMIN_COOKIE)?.value,
      new Date(),
    ))
  ) {
    return NextResponse.redirect(new URL(ADMIN_LOGIN_PATH, request.url));
  }

  const existing = request.cookies.get(SESSION_COOKIE)?.value;
  const issued =
    existing && (await verifySessionCookieValue(SESSION_SECRET, existing))
      ? null
      : await issueSessionCookieValue(SESSION_SECRET);
  const response = routed(request, issued);
  if (issued !== null) {
    // Set on a redirect too, so the browser keeps the session it is redirected with.
    response.cookies.set(SESSION_COOKIE, issued, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      maxAge: SESSION_TTL_SECONDS,
      path: "/",
    });
  }
  return response;
}

const LOCALE_HEADERS = [LOCALE_HEADER, NEXT_INTL_LOCALE_HEADER];

/** Sends the request on, under its locale for a public page, or redirects it under one. */
function routed(request: NextRequest, issued: string | null): NextResponse {
  const route = routeLocale(request.nextUrl);
  if (route.kind === "redirect") {
    return NextResponse.redirect(route.to);
  }
  // Forwarded on the downstream request too: without it the first request would run under an
  // ephemeral session the browser never receives.
  const headers =
    issued === null ? new Headers(request.headers) : withSessionCookie(request.headers, issued);
  // Only the proxy names the locale: a value sent by the client, in our header or in next-intl's,
  // is dropped, never trusted.
  const clientNamedLocale = LOCALE_HEADERS.some((name) => request.headers.has(name));
  for (const name of LOCALE_HEADERS) {
    headers.delete(name);
  }
  if (route.kind === "page") {
    headers.set(LOCALE_HEADER, route.locale);
  } else if (issued === null && !clientNamedLocale) {
    return NextResponse.next();
  }
  return NextResponse.next({ request: { headers } });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
