# 78: Locale routing with next-intl and a language switch

**What to build:** the public pages are served under `/en/...` and `/hu/...` with `next-intl`. A
path without a locale prefix (`/`, `/events`, `/events/<id>`, `/orders/<id>`) redirects to the same
path under `/en`. The shared header has a language switch that opens the same page in the other
language. The pages' texts move into message files (`en` complete; `hu` may still fall back to
English, ticket 79 translates it). The admin pages (`/admin/...`) and the API routes (`/api/...`)
are outside the locale routing and work exactly as today. The E2E specs follow the new URLs.
Spec: docs/specs/languages-and-catalog-cache.md

**Blocked by:** None (can start immediately)

**Owns:** apps/web/src/i18n, apps/web/src/middleware.ts, apps/web/messages, apps/web/next.config.ts, apps/web/package.json, pnpm-lock.yaml, apps/web/src/app/[locale], apps/web/src/app/layout.tsx, apps/web/src/app/page.tsx, apps/web/src/app/api-status.tsx, apps/web/src/app/events, apps/web/src/app/orders, apps/web/src/components/site, apps/e2e/tests/home.spec.ts, apps/e2e/tests/purchase.spec.ts, apps/e2e/tests/seat-map-stream.spec.ts, docs/architecture/languages.md, docs/adr/0029-locale-prefixed-routes-with-next-intl.md

**Shared:** docs/index.md, docs/architecture/index.md, docs/adr/index.md, docs/glossary.md

**PR:** languages

**Status:** ready-for-agent

- [ ] `/en/...` and `/hu/...` serve the home, events, event and order pages; `/`, `/events`, `/events/<id>` and `/orders/<id>` redirect to the `/en` path, keeping the rest of the path and the query
- [ ] An unknown locale prefix answers with the not-found page, not an error
- [ ] The header's language switch opens the same page (same event, same order) in the other language, and the page's `<html lang>` matches its locale
- [ ] `/admin`, `/admin/login` and every `/api/...` route answer exactly as before (no redirect, no locale prefix); the seat-map stream and tRPC keep working
- [ ] Every user-facing text of the public pages comes from the message files; `en` has every key, and a missing `hu` key falls back to English instead of failing the page
- [ ] The E2E specs pass against the locale-prefixed URLs; no protected E2E file changes
- [ ] An ADR records the locale-prefix decision and its alternatives (cookie, default without prefix); a docs page describes the routing, the message files and the middleware's matcher
