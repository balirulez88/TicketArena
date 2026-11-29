# 0026: Strict one-second admission window

- **Status:** Proposed
- **Date:** 2026-11-29
- **Supersedes:** [0008](0008-waiting-room-admission.md) in part: the token bucket of its **Rate**
  line. Its `maxActive` cap and everything else stand.
- **Spec:** [TicketArena MVP](../specs/ticketarena-mvp.md) (Load tests: "admission never exceeds
  `admitRate`")

## Context

ADR 0008 rated admissions with a token bucket per event: burst `admitRate`, refilled at
`admitRate` per second. A bucket bounds the admissions of any span `s` by `admitRate × (1 + s)`,
so two ticks under a second apart may together admit up to twice `admitRate`. The worker ticks
once a second, but its timer can fire a millisecond early and each tick reads the clock after a
database query. The 2026-11-28 storm runs (ticket 39) measured two ticks 997–999 ms apart
admitting 10 + 9 = 19 in one sliding second against `admitRate` 10, with the bucket holding. The
spec's criterion, as decided for ticket 39 (`.devflow/questions.md`), is the strict reading: no
sliding one-second window ever holds more than `admitRate` admissions. A storm run must also be
judged over every admission it made, and the admitted set forgets an admission when its slot is
freed.

## Decision

The admit script limits admissions by a **sliding one-second window** of the caller's clock in
place of the token bucket: a tick admits at most `admitRate` minus the admissions granted less
than 1,000 ms before its `now` (and at most the free `maxActive` slots).

- The window reads the event's **admission log**, a ZSET `jti → admittedAt` that the same atomic
  script writes for every admission it grants. Concurrent tickers therefore share one window, as
  they shared one bucket.
- The log keeps each entry for the admission TTL (30 minutes) whether its slot is later freed or
  not, then the script trims it. It holds at most `admitRate × 1,800` entries per event, and it is
  the full admission history the storm report judges.
- An entry stamped after `now` (a clock that stepped back) still counts, so stepping back admits
  nothing extra.
- Immediate admissions after the queue closes stay outside the window and the log, as they stayed
  outside the bucket.

## Alternatives considered

- **Keep the bucket and add the window:** the window bounds every span `s` by
  `admitRate × (⌊s⌋ + 1)`, never more than the bucket's `admitRate × (1 + s)`, so the bucket would
  never decide anything; dead state in every tick.
- **Space the ticks at least 1,000 ms apart in the worker:** holds only for one worker with an
  honest timer; several workers, or a slow tick followed by a fast one, still overlap. The limit
  must be in the one atomic script all of them share.
- **Record the history outside the script** (worker logs, an outbox event per admission, polling
  the admitted set): logs and polls can miss or double-count, and an event per admission is a
  broker round trip for a number only the load test reads.

## Consequences

- No sliding second ever holds more than `admitRate` ticker admissions, by construction
  (`queue-store-contract.ts`, `queue-service.test.ts`).
- A tick less than a second after a full one admits nothing and the next tick takes its place: a
  run whose every tick fires early admits `admitRate` every other tick. The worker waits 1,000 ms
  after each pass, so gaps under a second are rare (ticket 39: the shortest 997 ms); the storm
  report's `meanPerSecond` shows what it costs.
- Redis holds one more key per event, bounded as above; `clearEvent` deletes it with the others.
- The storm report reads the log instead of the admitted set, so admissions that were reaped or
  freed during a run count too.
