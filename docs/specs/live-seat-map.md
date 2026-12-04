# Live seat map

**Status:** ready-for-agent

[← Specs](index.md)

## Problem

An admitted buyer sees seats taken by others only at the next 3-second poll, and every open event
page runs its own seat query against Postgres, so the load grows with the number of viewers.

## Solution

The seat map of an admitted buyer updates by itself within about 2 seconds of a seat being held or
freed. The number of viewers no longer multiplies the database queries. If the live connection does
not work, the page polls as it does today.

## User stories

1. As an admitted buyer, I want to see a seat become held or available within about 2 seconds, so
   that I do not choose a seat that is gone.
2. As an admitted buyer whose network blocks the live connection, I want the seat map to keep
   updating, so that I can still buy.
3. As an operator, I want the seat map's database load to depend on the events being watched, not on
   the number of viewers.

## Implementation decisions

- **Transport:** Server-Sent Events from a route of the web app. No new service and no public Fly
  endpoint.
- **Source:** Postgres. Each server instance runs one shared reader per watched event: at most one
  read per second, reads never overlap, and it runs only while that instance has a viewer of the
  event.
- **Messages:** a connection starts with the full seat map, in the shape `seats.map` returns. After
  that a message is sent only when the seat map changed, and it is again the full seat map. A
  reconnecting client therefore needs no replay.
- **Lifetime:** the server closes every connection before the platform's time limit; the client
  reconnects. A client that disconnects stops counting as a viewer.
- **Limit:** connecting counts as one query of the existing catalog limit, before the database is
  used.
- **Client:** the live seat map replaces the 3-second `seats.map` polling only while the connection
  works. The `queue.status` heartbeat does not change.
- **Authority:** the seat map is display only. Postgres alone decides a hold (ADR 0005).
- A new ADR records this, consistent with ADR 0008 (queue position stays polled) and ADR 0013.

## Assumptions

Decided without asking; each is easy to change later.

- The endpoint is as public as `seats.map`: it shows the same data under the same limit. The page
  opens the connection only once the buyer is admitted.
- The platform limit is Vercel's 300 seconds (fluid compute, every plan); the server closes at about
  240 seconds.
- Vercel ends a function on client disconnect only when the route opts in (`supportsCancellation`),
  so the route does. Without it a lost viewer would count until the connection's own deadline.
- A change is sent as a full seat map, not as a difference. Events are small enough today.
- A keep-alive message every few seconds is not a seat update: it lets the client notice a
  connection that is open but silent, and lets the server notice a lost client.
- "About 2 seconds" is the read interval plus delivery, in normal operation. It does not cover a
  reconnect or the polling fallback.

## Testing decisions

- The route handler is tested against real Postgres: snapshot, change, many viewers with one reader,
  no reads after the last viewer leaves, limit, planned close.
- The event page component is tested with a fake connection for the live update, the fallback and
  the return to live updates.
- A Playwright test uses two browsers: a seat held in one appears in the other without a reload and
  without the second browser polling `seats.map`.

## Out of scope

Queue position and order status over SSE; notifications through Redis or NATS.

## Later

Sending only the changed seats, if seat maps grow large.
