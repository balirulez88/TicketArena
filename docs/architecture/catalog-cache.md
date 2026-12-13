# Catalog cache

[← Architecture](index.md)

Decision: [ADR 0030](../adr/0030-catalog-read-through-cache.md) (read-through with an expiry, no
invalidation). Code: `apps/web/src/server/catalog-cache.ts` (module),
`apps/web/src/server/routers/events.ts` (its only user), `CATALOG_CACHE_TTL_MS` in
`apps/web/src/server/env.ts`.

`events.list` and `events.get` read through Redis: a fresh stored answer is returned without a
database query; otherwise Postgres is read and the answer stored. Of `events.list` only the
unfiltered first page is cached (no `q`, `category`, `city`, `from`, `to` or `cursor`, and
`availableOnly` not `true`): the page most visitors and the home page ask for. A filtered query or a
later page always reads Postgres. Nothing else is cached: seat state (`seats.map`, the seat map
stream), holds, orders and the waiting room always read their source.

A started event is never listed, cached or not: `events.list` passes the cache a check against the
request's clock, and a stored first page that lists an event started since it was loaded is not
served but reloaded from Postgres and stored again. It is reloaded rather than trimmed, so the page
keeps its 20 events and its `nextCursor`.

## Module surface

| Export                         | Role                                                                                                                                                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CatalogCache`                 | `eventList(load)` (the unfiltered first page), `eventDetail(eventId, load)`: the cached answer while fresh, else `load()` (Postgres), stored when it passes the output schema. A `load` that throws stores nothing |
| `createCatalogCache(config)`   | `readEnv`, `logger`, `prefix` (default none), `now` (epoch ms, default `Date.now`; tests inject it)                                                                                                                |
| `parseCatalogCacheEnv` (`env`) | `REDIS_URL`, `REDIS_CONNECT_TIMEOUT_MS`, `REDIS_COMMAND_TIMEOUT_MS`, `CATALOG_CACHE_TTL_MS`                                                                                                                        |

`createContextServices` builds one cache per process and the tRPC context carries it as
`ctx.catalogCache`. The field is optional: a context built by hand in a test has none, and the
procedures then read Postgres on every call.

## Keys

All keys start with the cache's `prefix` (the web app uses none). They live in the same Redis as
the waiting room, reached over `REDIS_URL` with the node-redis bounded client
(`createBoundedRedis`), on a connection of their own.

| Key                                  | Content                                                        |
| ------------------------------------ | -------------------------------------------------------------- |
| `<prefix>catalog:v3:events`          | the unfiltered first page of `events.list` (`eventListOutput`) |
| `<prefix>catalog:v3:event:<eventId>` | one `events.get` answer (`eventDetailOutput`)                  |

The version in the key changes whenever an answer's shape or meaning changes, so an answer stored
by an earlier version (another web process during a deploy, or one written just before it) is never
served, even one that would pass today's schema. `v2` (ticket 81): events carry `startsAt`,
`category`, `city` and `timeZone`. `v3` (ticket 82): the list answer is a page,
`{ items, nextCursor }`, of future events in `(startsAt, id)` order (the detail key moved with it:
one version for all keys). The keys of earlier versions (`catalog:v2:...` and the unversioned
`catalog:events` / `catalog:event:<id>`) are no longer read and expire on their own Redis TTL.

Each value is `superjson` of `{ expiresAt, value }`, so dates come back as dates. Freshness is
decided by `expiresAt` against the cache's clock; the key also gets a Redis TTL of the same length
(`SET … PX`), only so that Redis drops old entries. A stored value that does not pass its output
schema is a miss and is overwritten. An unknown event
(`NOT_FOUND`) is never stored.

## Expiry

`CATALOG_CACHE_TTL_MS`, a positive integer in ms, default 30,000; validated by `parseServerEnv`,
`parseCatalogCacheEnv` and `parseCatalogCacheExpiryEnv`, whose message names the variable. An
invalid value stops the app: `register` in `apps/web/src/instrumentation.ts` checks it when the
server starts, and `createCatalogCache` when the cache is built. There is no invalidation: a re-seed or the
load-test fixture shows up after at most one expiry (ADR 0030).

## Outage behaviour

A catalog request never fails because of the cache.

- **Redis unavailable or slow** (`RedisUnavailableError`: no connection, or no reply within
  `REDIS_COMMAND_TIMEOUT_MS`): the procedure answers from Postgres and logs one warning,
  `catalog cache skipped: Redis is unavailable`, with the key. A failed read is not followed by a
  write, so one request logs at most one line. A hung Redis therefore delays a catalog request by
  up to the connect or command timeout.
- **Redis refuses the command** (an error reply, e.g. a wrong password): the same, logged as
  `catalog cache skipped: Redis refused the command`.
- **No `REDIS_URL`:** the cache is off and nothing is logged (a build or test context without
  Redis is not misconfigured for an optimisation).
- **`REDIS_URL` or a Redis timeout set but invalid:** logged once, at the first catalog request,
  naming the variable; the cache stays off for the process. (An invalid `CATALOG_CACHE_TTL_MS` is a
  configuration error and stops the app at start; see Expiry.)

The Redis-outage behaviour of the other procedures is unchanged (see
[waiting room](waiting-room.md)).
