import { isLocale, type Locale, routing } from "./routing";

/**
 * The request header the proxy names a public page's locale in. The root layout, shared with the
 * admin pages, has no `[locale]` segment to read, so it learns the locale from here.
 */
export const LOCALE_HEADER = "x-ticketarena-locale";

/**
 * next-intl's own request header. Without `setRequestLocale` the library falls back to it, and a
 * client can send it, so the proxy drops it like the header above and the render never reads it.
 */
export const NEXT_INTL_LOCALE_HEADER = "x-next-intl-locale";

/**
 * The locale of one server render: the one the proxy named for a public page, or else English. It
 * is not taken from next-intl's `requestLocale`, which outside the `[locale]` segment (the admin
 * pages) falls back to a header the client controls.
 */
export function renderLocale(headers: Headers): Locale {
  const named = headers.get(LOCALE_HEADER) ?? undefined;
  return isLocale(named) ? named : routing.defaultLocale;
}

export type LocaleRoute =
  | { readonly kind: "outside" }
  | { readonly kind: "page"; readonly locale: Locale }
  | { readonly kind: "redirect"; readonly to: URL };

const OUTSIDE_LOCALE_ROUTING = ["/api", "/admin", "/_next", "/_vercel"];

/**
 * Where a request goes under the locale prefix (ADR 0029). The API and the admin pages are outside
 * it: their URLs are fixed (tRPC clients, the seat map stream, operators' bookmarks) and they stay
 * English. A path naming a file (`/robots.txt`) is not a page and stays where it is. Every other path
 * either starts with a locale or is sent, path and query kept, under the default one; an unknown
 * prefix (`/de/events`) is sent there too and ends on the not-found page.
 */
export function routeLocale(url: URL): LocaleRoute {
  const { pathname } = url;
  const outside = OUTSIDE_LOCALE_ROUTING.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
  const lastSegment = pathname.slice(pathname.lastIndexOf("/") + 1);
  if (outside || lastSegment.includes(".")) {
    return { kind: "outside" };
  }
  const first = pathname.split("/")[1];
  if (isLocale(first)) {
    return { kind: "page", locale: first };
  }
  const to = new URL(url);
  to.pathname = `/${routing.defaultLocale}${pathname === "/" ? "" : pathname}`;
  return { kind: "redirect", to };
}
