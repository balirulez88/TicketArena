# 78: Locale routing with next-intl and a language switch

**What to build:** the public pages are served under `/en/...` and `/hu/...` with `next-intl`. A
path without a locale prefix (`/`, `/events`, `/events/<id>`, `/orders/<id>`) redirects to the same
path under `/en`. The shared header has a language switch that opens the same page in the other
language. The locale routing joins the existing Next.js 16 entry point, `apps/web/src/proxy.ts`
(ADR 0012): no `middleware.ts` is added, and the proxy keeps issuing the guest session and
guarding the admin pages as today. The texts of the public pages and of every component they
render move into message files (`en` complete; `hu` may still fall back to English, ticket 79
translates it), and links between public pages keep the current locale. The admin pages
(`/admin/...`) and the API routes (`/api/...`) are outside the locale routing and work exactly as
today. The E2E specs follow the new URLs.
Spec: docs/specs/languages-and-catalog-cache.md

**Blocked by:** None (can start immediately)

**Owns:** apps/web/src/i18n, apps/web/src/proxy.ts, apps/web/src/proxy.test.ts, apps/web/messages, apps/web/next.config.ts, apps/web/package.json, pnpm-lock.yaml, apps/web/src/app/[locale], apps/web/src/app/layout.tsx, apps/web/src/app/page.tsx, apps/web/src/app/api-status.tsx, apps/web/src/app/events, apps/web/src/app/orders, apps/web/src/components/site, apps/web/src/components/home, apps/web/src/components/events, apps/web/src/components/seat-map, apps/web/src/components/hold, apps/web/src/components/checkout, apps/web/src/components/queue, apps/web/src/components/theme, apps/e2e/tests/home.spec.ts, apps/e2e/tests/purchase.spec.ts, apps/e2e/tests/seat-map-stream.spec.ts, docs/architecture/languages.md, docs/adr/0029-locale-prefixed-routes-with-next-intl.md

**Shared:** docs/index.md, docs/architecture/index.md, docs/adr/index.md, docs/glossary.md

**PR:** languages

**Status:** done

**Completed:** 2026-12-07 on devflow/run-202612072009-languages (run 202612072009)

- [ ] `/en/...` and `/hu/...` serve the home, events, event and order pages; `/`, `/events`, `/events/<id>` and `/orders/<id>` redirect to the `/en` path, keeping the rest of the path and the query
- [ ] An unknown locale prefix answers with the not-found page, not an error
- [ ] The header's language switch opens the same page (same event, same order) in the other language, and the page's `<html lang>` matches its locale
- [ ] `/admin`, `/admin/login` and every `/api/...` route answer exactly as before (no redirect, no locale prefix); the seat-map stream and tRPC keep working
- [ ] The proxy still issues the guest session on a locale-prefixed page and still sends an unauthenticated `/admin` request to `/admin/login`; its existing tests pass unchanged in what they assert
- [ ] Every user-facing text of the public pages and of the components they render (home, events, seat map, hold, checkout, queue, site, theme switch) comes from the message files; `en` has every key, and a missing `hu` key falls back to English instead of failing the page
- [ ] A link between public pages (event card to event page, checkout to order page, header links) keeps the page's locale
- [ ] The E2E specs pass against the locale-prefixed URLs; no protected E2E file changes

**Documentation deliverable (reviewed, not test-verified):** an ADR records the locale-prefix
decision and its alternatives (cookie, default without prefix), and a docs page describes the
routing, how it joins the proxy, and the message files.
