# 0030: Catalog read-through cache with an expiry, no invalidation

- **Status:** Accepted
- **Date:** 2026-12-07
- **Spec:** [Hungarian and English pages, and a catalog cache](../specs/languages-and-catalog-cache.md)

## Context

`events.list` and `events.get` read Postgres on every request. On an on-sale peak the catalog is
the most read and the least changing data, so it puts the most load on the database exactly when
the booking transactions need it. Events change only through the seed and the load-test fixture;
no procedure edits an event. Redis is already in every deployment for the waiting room
([ADR 0002](0002-redis-waiting-room.md), [ADR 0025](0025-node-redis-over-tls-for-the-queue.md)),
with every call bounded so an outage fails fast (ticket 63).

## Decision

`events.list` and `events.get` **read through a Redis cache with a short expiry, and nothing
invalidates it.**

- A fresh stored answer is returned without a database query; otherwise Postgres is read and its
  answer stored. The expiry is `CATALOG_CACHE_TTL_MS` (default 30 s) in the web app's validated
  server env.
- A catalog up to one expiry old is acceptable: events change only through the seed and the
  load-test fixture, which run outside a peak, and the catalog holds no seat, hold, order or
  waiting-room state. Those are never cached; seat state stays decided by Postgres
  ([ADR 0005](0005-postgres-seat-state-row-locks.md)).
- The cache never fails a catalog request. When Redis is unavailable, slow (a bounded command) or
  refuses the command, the procedure answers from Postgres and logs the skip. An unknown event is
  not stored.

## Alternatives considered

- **Invalidate on write** (delete the keys when an event changes): there is no write path in the
  app to hook, only the seed and the fixture, which would have to learn about the web app's keys.
  It would add coupling for staleness no one notices.
- **In-process memory cache:** each serverless instance would keep its own copy, so a cold
  instance on a peak still reads Postgres; Redis is shared by all instances.
- **HTTP or CDN caching:** out of scope in the spec; tRPC queries carry per-session cookies, and
  the rate limit must still count every catalog query.

## Consequences

- A changed event (a re-seed) shows up after at most one expiry. Someone who needs it at once can
  delete the `catalog:*` keys or wait out the expiry.
- Amendment (ticket 81, [ADR 0031](0031-utc-storage-venue-local-time.md)): the keys carry a version
  (`catalog:v2:...`), bumped when an answer's shape changes, so an older answer is never served.
- Amendment (ticket 82): `events.list` is paged and filtered; only its unfiltered first page is
  cached (`catalog:v3:...`), filtered queries and later pages read Postgres.
- During a hung Redis each catalog request waits up to the Redis command or connect timeout
  before it reads Postgres; the catalog is slower, not down.
- If events ever become editable in the app, this decision must be revisited (invalidation or a
  much shorter expiry).
