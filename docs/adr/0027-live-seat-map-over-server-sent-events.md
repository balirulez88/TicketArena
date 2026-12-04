# 0027: Live seat map over server-sent events

- **Status:** Accepted
- **Date:** 2026-12-04
- **Spec:** [Live seat map](../specs/live-seat-map.md)

## Context

An admitted buyer learns of taken seats only at the next 3-second `seats.map` poll, and every open
event page runs its own seat query, so the database load grows with the number of viewers. The web
app runs on serverless functions, which end after a fixed time, and the worker has no public
address ([ADR 0013](0013-deployment-topology.md)). [ADR 0008](0008-waiting-room-admission.md)
rejected pushing the queue position because serverless functions are a poor host for long
connections.

## Decision

The web app serves an event's **seat map stream**: server-sent events from one route handler, read
from Postgres.

- **Full maps, no replay:** a connection starts with the full seat map, and each change sends a new
  full one. A reconnecting client has missed nothing, so the server keeps no history and no state
  per client beyond its connection.
- **One reader per event and process:** all viewers of an event share one read per second at most.
  Reads do not overlap, and they stop with the last viewer. Only a read that has not settled after
  60 s is given up, so that a lost database connection cannot block an event for ever.
- **Bounded connections:** the server closes each connection after 240 s, before the platform's
  300 s limit, and the browser reconnects. A process holds at most 500; above that a new one is
  refused and its page polls.
- **Display only:** Postgres alone decides a hold ([ADR 0005](0005-postgres-seat-state-row-locks.md)).

This is consistent with the earlier decisions:

- **ADR 0008** stands: clients still poll `queue.status`, which is also the heartbeat of their
  slot. Its objection to long connections does not apply here, because these are short enough for
  the platform and losing one loses nothing.
- **ADR 0013** stands: no new service, and no public endpoint on Fly.io.

## Alternatives considered

- **Keep polling:** simplest, but the load grows with the viewers and a change takes up to 3 s.
- **Poll with a shared cache:** bounds the database load, but not the requests, and adds its own
  delay to the poll's.
- **Notifications through Redis or NATS:** fewer reads while nothing changes, but every writer of a
  seat must publish, a lost message leaves a wrong map, and the web app would need a connection to a
  broker it cannot reach today.
- **Postgres `LISTEN`/`NOTIFY`:** needs a session per process, which Neon's transaction-mode pooler
  does not give.
- **WebSockets, or a push service on Fly.io:** two-way traffic nobody needs, or a new public service.
- **Sending only the changed seats:** smaller messages, but a client must then never miss one. It
  can be added if seat maps grow large.

## Consequences

- The database load depends on the events watched and the server instances, not on the viewers.
- Each viewer holds a connection and keeps a function instance busy for as long as it watches.
- A lost client is noticed at once only where the platform cancels the function; on Vercel the route
  must opt in ([deployment](../operations/deployment.md#seat-map-stream)). Otherwise it counts as a
  viewer until its connection's deadline.
- A change is seen up to one read interval late, and every change costs each viewer a full map.
