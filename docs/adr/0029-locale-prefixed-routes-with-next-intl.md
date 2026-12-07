# 0029: Locale-prefixed public routes with next-intl

- **Status:** Accepted
- **Date:** 2026-12-07
- **Spec:** [Hungarian and English pages, and a catalog cache](../specs/languages-and-catalog-cache.md)

## Context

The public pages must exist in Hungarian and English, with English the default, and a visitor must
be able to switch language without losing the page (the same event, the same order). The admin
pages and the API stay English and must keep their URLs: tRPC clients, the seat map stream
([ADR 0027](0027-live-seat-map-over-server-sent-events.md)) and the admin login all call fixed
paths. The Next.js 16 entry point is `proxy.ts`, which already issues the guest session and guards
the admin pages ([ADR 0012](0012-identity-service-seam.md)); Next.js allows only one.

## Decision

Every public URL carries its locale as the first path segment, always: `/en/...` and `/hu/...`
(`localePrefix: "always"` in next-intl's terms). Texts come from `next-intl` message files.

- **Default without detection:** a public path without a locale (`/`, `/events`, `/events/<id>`,
  `/orders/<id>`) redirects (307) to the same path and query under `/en`, whatever language the
  browser asks for, and no locale cookie is set. A URL alone decides the language, so a shared link
  opens the same page for everyone.
- **One entry point:** the locale routing is a step of `proxy.ts`, after the admin guard and the
  guest session, never a second middleware. `/api/...`, `/admin/...`, Next's own paths and file
  paths are outside it and pass exactly as before. The proxy names the page's locale in a request
  header it alone sets (a client's value is dropped), because the root layout, shared with the
  admin pages, has no locale segment to read `<html lang>` from.
- **Hand-written routing, next-intl for texts:** the routing is a small pure function
  (`routeLocale`), not next-intl's middleware. Its job here is a prefix check and a redirect, and
  it has to be merged with the session step anyway; next-intl's middleware and navigation modules
  also cannot be loaded by the unit test runner as the app's tests run it. Texts, the request
  config, the client provider and typed message keys are next-intl's.
- **English is complete, others fall back:** `en.json` holds every key and types every
  translation call. Another locale's file is merged over English, so a missing key shows English
  instead of failing the page.
- **Admin stays English:** without a locale from the proxy, a render uses English.

## Alternatives considered

- **Locale in a cookie, URLs unchanged:** no redirects and no new routes, but a URL would not say
  its language: a shared or bookmarked link could open in the other one, caches and crawlers see
  one URL for two pages, and a server render would depend on a cookie.
- **Default locale without a prefix (`as-needed`):** English keeps today's URLs, but one page then
  has two shapes (`/events` and `/hu/events`), the proxy must rewrite rather than redirect, and the
  language switch and links must treat English as a special case.
- **Locale from `Accept-Language`:** convenient on a first visit, but the same URL would answer in
  different languages, which the spec rules out (English is the default).
- **next-intl's middleware:** less code of our own, but it must be composed with the session and
  admin steps by copying its internal request headers, and its modules do not load under the app's
  test runner without changing the test configuration.

## Consequences

- Every public page renders on request: the root layout reads the proxy's header.
- Changing language is a full page load (a plain link), because the root layout holds the locale
  and a client-side navigation keeps it.
- A link between public pages must use `Link` from `@/i18n/navigation`, which adds the current
  locale; a plain `next/link` to `/events` would be redirected to `/en/events`, dropping a
  Hungarian visitor's language.
- An unknown prefix (`/de/events`) is redirected under `/en` and answers with the not-found page.
- A new language is a new message file and an entry in `routing.locales`.
