# 72: Rate limit for the public catalog queries

**What to build:** one client IP address may make 600 catalog and seat-map queries per minute,
counted together across every server instance. Above that the query is refused and the client learns
when to try again; a buyer keeps the last known seat map. Without a trusted address or without Redis
the query passes. The operations docs say what the limiter needs on Vercel.
Spec: docs/specs/catalog-rate-limit.md

**Blocked by:** None (can start immediately)

**Status:** done

**Completed:** 2026-12-04 on devflow/run-202612041429 (run 202612041429)

- [x] `events.list`, `events.get` and `seats.map` share one limit of 600 queries per minute per client IP address, also when the queries reach different server instances; another address is not affected
- [x] A query above the limit is refused with `TOO_MANY_REQUESTS` and the client-visible error data says how long to wait; after that time queries pass again
- [x] The address comes only from the trusted proxy header on the trusted platform; without it, or with a forged header elsewhere, the query passes uncounted
- [x] When Redis is stopped or hangs, the query still succeeds within a bounded time and the failure is logged without the address
- [x] A seat-map refresh refused with `TOO_MANY_REQUESTS` leaves the last known seats and the hold controls on screen
