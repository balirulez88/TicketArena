# Catalog rate limit

**Status:** ready-for-agent

[← Specs](index.md)

## Problem

The public catalog and seat-map queries (`events.list`, `events.get`, `seats.map`) read Postgres on
every call and have no limit. One client can send as many as it likes and slow them down for every
buyer.

## Solution

One client IP address may make 600 of these queries per minute, counted together. A client above the
limit is refused and told how long to wait. Buyers notice nothing in normal use, and a refused
refresh leaves the last known seat map on screen.

## User stories

1. As a buyer, I want the catalog to stay fast when another client floods it, so that I can choose
   seats.
2. As a client above the limit, I want to know when I may try again, so that I can wait exactly that
   long.
3. As a buyer whose seat map cannot be refreshed, I want to keep the last known seats and my hold.
4. As an operator, I want the catalog to keep working without Redis, so that the limiter is never the
   cause of an outage.

## Implementation decisions

- **Scope:** exactly the three queries above. The queue, admission, booking, session and admin
  procedures and the admin limiter do not change.
- **Identity:** the client IP address from the header the hosting platform sets itself
  (`x-vercel-forwarded-for`), trusted only when the process runs on Vercel (`VERCEL=1`). Anywhere
  else a client could write the header, so it is ignored. Without a trusted, valid address the
  request passes and Redis is not asked.
- **Limit:** 600 queries per 60 seconds per address, in one fixed window that starts with the first
  query. Each query counts, so a batched HTTP request counts once per query in it. The count lives in
  the shared Upstash store, and counting a query and setting the window's expiry is one atomic step.
- **Refusal:** `TOO_MANY_REQUESTS`, before the database is used. The error data carries
  `retryAfterMs`, the time left of the window.
- **Outage:** when the store cannot be reached, is misconfigured or does not answer within one
  second, the query passes and the failure is logged. No log line contains the address.

## Assumptions

Decided without asking; each is easy to change later.

- A fixed window is enough: a client can make up to 1,200 queries around a window boundary.
- The limiter uses the Upstash REST API, like the admin limiter (ADR 0025).
- The limit counts full addresses; IPv6 networks are not grouped.
- `retryAfterMs` is in the tRPC error data only. A batched response has one set of HTTP headers for
  several queries, so there is no `Retry-After` header.

## Testing decisions

- The API is tested through the real router and the same fetch handler as the API route, against the
  test Redis: allowed, refused, counted together, shared by two server instances, outage.
- The seat map is tested through the event page component with a refused refresh.
- The existing purchase E2E stays green unchanged. It has no trusted header, so it is never limited.

## Out of scope

Limits on other procedures, per-session limits, bot detection, and a configurable limit or header.

## Later

Grouping IPv6 addresses by network, and a client that pauses its polling until `retryAfterMs` passes.
