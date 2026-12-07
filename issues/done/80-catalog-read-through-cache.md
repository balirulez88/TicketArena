# 80: Catalog read-through cache in Redis

**What to build:** `events.list` and `events.get` answer from a Redis cache when it holds the
answer, and otherwise read Postgres and store the answer with a short expiry. The expiry comes from
the web app's validated server env (`parseServerEnv`) with a default, and is injected; the cache is
a small module behind a narrow interface, reached through the tRPC context. When Redis is
unavailable or slow (`RedisUnavailableError`, a bounded command), the procedures read Postgres as
today and log the skip once per failure; a catalog request never fails because of the cache. An
unknown event is not cached. Nothing that holds seat, hold, order or waiting-room state is cached.
Spec: docs/specs/languages-and-catalog-cache.md

**Blocked by:** None (can start immediately)

**Owns:** apps/web/src/server/catalog-cache.ts, apps/web/src/server/catalog-cache.test.ts, apps/web/src/server/routers/events.ts, apps/web/src/server/routers/catalog.test.ts, apps/web/src/server/trpc.ts, apps/web/src/server/env.ts, apps/web/src/server/env.test.ts, apps/web/src/app/api/trpc, docs/architecture/catalog-cache.md, docs/adr/0030-catalog-read-through-cache.md

**Shared:** docs/index.md, docs/architecture/index.md, docs/adr/index.md, docs/glossary.md

**PR:** catalog-cache

**Status:** done

**Completed:** 2026-12-07 on devflow/run-202612072009-catalog-cache (run 202612072009)

- [ ] A second `events.list` within the expiry is answered without a database query, and the same holds for `events.get` of one event; a test counts the database calls
- [ ] After the expiry the next call reads Postgres again and returns the changed catalog (time is injected in the test, not waited for)
- [ ] With Redis unavailable both procedures return the database answer, and the skip is logged; the existing Redis-outage behaviour of the other procedures is unchanged
- [ ] `events.get` of an unknown event still answers with the event-not-found error and stores nothing
- [ ] The expiry is a validated server env value with a default; an invalid value fails at start with a message naming the variable
- [ ] The cached answers pass the same output schemas as today (`eventListOutput`, `eventDetailOutput`), including after a round trip through Redis (dates come back as dates)

**Documentation deliverable (reviewed, not test-verified):** an ADR records read-through with an
expiry and why there is no invalidation, and a docs page describes the keys, the expiry and the
outage behaviour.
