# 73: Live seat map stream

**What to build:** a client can open a Server-Sent Events connection for an event and receive its
full seat map at once, then a new one each time a seat changes, at most about a second later. All
viewers of an event on one server instance share one Postgres reader that runs only while someone is
watching. A new ADR records the decision, consistent with ADR 0008 and ADR 0013, and the architecture
and operations docs describe the stream and what it needs on Vercel.
Spec: docs/specs/live-seat-map.md

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] A new connection, also a reconnecting one, first receives the event's full current seat map in the shape `seats.map` returns; a malformed event id and an unknown event are refused
- [ ] A seat held or freed in Postgres reaches every open connection of that event within 2 seconds, and nothing but keep-alives is sent while no seat changes
- [ ] Many viewers of one event on one server instance cause at most one seat-map read per second together, and the reads stop after the last viewer disconnects
- [ ] The server closes each connection itself before the platform's time limit, and a failed database read ends the connections without crashing the process or leaving a reader behind
- [ ] Connecting counts as one query of the existing catalog limit; a client above the limit is refused with HTTP 429 before the database is used
