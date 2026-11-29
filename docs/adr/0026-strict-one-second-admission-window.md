# 0026: Strict one-second admission window

- **Status:** Accepted (2026-11-29, PR #24 review, once the window ran on Redis execution time)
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

The admit script limits admissions by a **sliding one-second window** in place of the token
bucket: a tick admits at most `admitRate` minus the admissions granted less than 1,000 ms before
it executes (and at most the free `maxActive` slots).

- The window and the admission log run on **one clock: the time Redis executes the script**
  (`TIME`, read inside it), never the caller's `now`. A caller samples `now` before its command
  reaches Redis. Two tickers that sample 1,000 ms apart can be executed 100 ms apart, and on their
  own clocks both would be granted a full `admitRate` while the log showed them a second apart
  (PR #24 review). Scripts execute one at a time, so execution times are ordered. The slot's
  `lastSeenAt` and the admission's expiry stay on the caller's clock, which the heartbeat, the
  reaper and the token check compare them with. Tests may replace `TIME` with a stand-in
  (`executionClock` on the store); production never does.

- The window reads the event's **admission log**, a ZSET `jti → admittedAt` that the same atomic
  script writes for every admission it grants. Concurrent tickers therefore share one window, as
  they shared one bucket.
- The log keeps each entry for the admission TTL (30 minutes) whether its slot is later freed or
  not, then the script trims it. It holds at most `admitRate × 1,800` entries per event, and it is
  the full admission history the storm report judges. Its key TTL is set to the admission TTL on
  every tick that admits someone, so the log also expires once the ticker stops.
- An entry stamped after the current execution time (a Redis clock that stepped back) still
  counts, so stepping back admits nothing extra.
- Immediate admissions after the queue closes stay outside the window and the log, as they stayed
  outside the bucket.

## Alternatives considered

- **The caller's clock** (the first version of this decision): the tick's `now` is taken before
  the command travels to Redis and waits there, so it can disagree with the order and the gaps in
  which Redis grants admissions. It cannot bound what Redis grants in one real second.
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

- No sliding second of Redis execution time ever holds more than `admitRate` ticker
  admissions, by construction (`queue-store-contract.ts`, on both adapters: ticks whose callers
  sampled a second or a minute apart but ran within one second admit `admitRate` between them;
  `queue-service.test.ts`).
- The admission log's stamps are Redis's, so the storm report judges the limit on the same clock
  that enforced it.
- A tick less than a second after a full one admits nothing and the next tick takes its place: a
  run whose every tick fires early admits `admitRate` every other tick. The worker waits 1,000 ms
  after each pass, so gaps under a second are rare (ticket 39: the shortest 997 ms); the storm
  report's `meanPerSecond` shows what it costs.
- Redis holds one more key per event, bounded as above; `clearEvent` deletes it with the others.
- The storm report reads the log instead of the admitted set, so admissions that were reaped or
  freed during a run count too.
