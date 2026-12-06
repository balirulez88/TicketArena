# Hungarian and English pages, and a catalog cache

**Status:** ready-for-agent

[← Specs](index.md)

## Problem

Every page of the public site is in English only, with English date and price formats, so a
Hungarian visitor cannot read it in their own language. The event catalog (`events.list`,
`events.get`) is read from Postgres on every request: on an on-sale peak the most read and least
changing data puts the most load on the database.

## Solution

- The public pages exist in Hungarian and English with `next-intl`, under a locale prefix:
  `/en/...` and `/hu/...`. A path without a prefix redirects to `/en/...` (English is the default).
  A language switch in the shared header keeps the visitor on the same page. Dates and prices are
  formatted for the page's locale. The admin pages (`/admin`) and the API routes (`/api`) stay
  outside the locale routing and stay English.
- `events.list` and `events.get` read through a Redis cache with a short expiry. When Redis is
  unavailable they read Postgres as today, and the request does not fail because of the cache.
  Seat state, holds, orders and the waiting room are never cached.

## Decisions

- Locale prefix on every public URL (`localePrefix: "always"`), English default; languages `hu` and
  `en` only.
- The cache is read-through with an expiry only, no invalidation: events change only through the
  seed and the load-test fixture, and a catalog up to one expiry old is acceptable. The expiry is
  configured in the web app's validated server env, with a default.

## Out of scope

- Translating the admin pages, server error logs and e-mails.
- Caching anything that holds seat or order state; a CDN or HTTP cache.

## Tickets

- `issues/78`: locale routing with `next-intl` and the language switch (PR group `languages`).
- `issues/79`: the public pages translated to Hungarian (PR group `languages`, after 78).
- `issues/80`: the catalog read-through cache (PR group `catalog-cache`).
