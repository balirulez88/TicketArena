# Load tests (k6)

[← Operations](index.md) · [← System map](../index.md)

Capacity and durability claims backed by repeatable runs (ticket 39, spec "Load tests"). They run
**outside the quality gate** ([ADR 0010](../adr/0010-real-infrastructure-tests.md): the gate
asserts invariants, k6 measures throughput and latency) and **locally only**, against Docker
Compose ([ADR 0013](../adr/0013-deployment-topology.md): free tiers would rate-limit them).

## The stack

`infra/load/compose.yaml` is the whole system under Compose, as its own project
(`ticketarena-load`) with its own volumes and **no host ports**. It never touches the
`pnpm infra:up` services, their data or their ports, and `pnpm infra:up` does not start it.

| Service                      | What                                                                                                                                                                                                                                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `postgres`, `redis`, `nats`  | `extends` the services of `docker-compose.yml` (same images, health checks); NATS reads `NATS_CONF`, default `infra/nats/nats.conf`                                                                                                                                                                                      |
| `migrate`                    | `prisma migrate deploy` once, from the worker image                                                                                                                                                                                                                                                                      |
| `worker`                     | the production worker image (`infra/fly/worker/Dockerfile`), `ADMIT_RATE_PER_SECOND` / `MAX_ACTIVE` from the environment                                                                                                                                                                                                 |
| `web`                        | `next start` from `infra/load/web.Dockerfile`, `WEB_REPLICAS` replicas (default 1), each **one** Node process with the default `pg` pool (10 connections), production mode: Vercel scales the web app out by instances, the replicas stand in for them                                                                   |
| `entry`                      | `haproxy:3.4.8-alpine` (`infra/load/haproxy.cfg`), the one entry point k6 talks to: least-connections over every `web` replica (filled from Docker's DNS), **at most 32 requests at a time per process** with the rest queued (50 s queue timeout), shared upstream connections, no retry, only abnormal requests logged |
| `web-metrics`                | the booking counters' Upstash-compatible REST endpoint; `parseServerEnv` accepts plain http only to `localhost`, so each web process forwards `localhost:8079` to it                                                                                                                                                     |
| `loadtest` (profile `tools`) | `pnpm --filter @ticketarena/worker loadtest` from the worker image: `fixture` creates a run's events; `storm-report` and `hot-seat-report` judge the run from Redis and Postgres (`apps/worker/src/load-test/`, tested at its seam in `fixture.test.ts`, `report.test.ts`, `command.test.ts`)                            |
| `k6` (profile `tools`)       | `grafana/k6:2.4.0`, the only k6 used (never a host install), running `infra/load/k6/*.js` against `entry`                                                                                                                                                                                                                |

Every web process preloads `infra/load/web-preload.mjs` (`NODE_OPTIONS=--import`, mounted, not in
the image): it writes the process's event-loop delay (p50, p99, max) every 5 s and runs the
`localhost:8079` forwarder. It is load-test tooling only; the web app knows nothing of it.

`infra/nats/nats.conf` is never edited for a run: the durability-cost run mounts
`infra/load/nats-sync-default.conf`, the same file without `sync_interval` (the nats-server
default, 2 minutes). The runner records what the running server applied
(`/varz`: `"sync_always": true` only for `always`).

## Running

From the repository root, with Docker running (Git Bash on Windows works; the runner sets
`MSYS_NO_PATHCONV`). Each command builds the images, starts a fresh stack, runs one scenario,
writes its results and removes the stack with its volumes (`down --volumes`):

```bash
infra/load/run.sh queue-storm             # 5,000 VUs; VUS=1000 / VUS=500 for the scaled runs
infra/load/run.sh hot-seat always         # NATS sync_interval: always (the repository's setting)
infra/load/run.sh hot-seat default        # NATS sync_interval at the nats-server default
```

Overrides: `VUS`, `RAMP`, `HOLD` (storm), `DURATION`, `CHURN_SECONDS` (hot seat),
`ADMIT_RATE_PER_SECOND`, `MAX_ACTIVE`, `WEB_REPLICAS` (web processes behind the entry; storm
default 6, hot seat 1), `K6_BASE_URL` (`http://web:3000` with `WEB_REPLICAS=1` sends k6 straight
to the one web process, the 2026-11-28 topology; the hot seat's default, so its runs stay
comparable with that baseline, and a diagnosis option for the storm), and `LOAD_TEST_RESULTS` (an
absolute path) for where the results go. Each
run writes to [`load-test-results/`](load-test-results/) under its own name,
`<scenario>-<VUs>vu[-sync-<setting>]-<replicas>web-<UTC time>` (a suffix when two start in the
same second), so a rerun never overwrites a recorded baseline: `<name>.k6.json` (k6's metrics), `<name>.report.json` (what the stores say),
`<name>.verdict.json` (pass or fail per criterion), `<name>.fixture.json`, `<name>.nats.txt`,
`<name>.stats.txt` (`docker stats` half-way), `<name>.netstat.txt` (each container's TCP
listen-queue overflows and drops, and the resets it sent, `TCPAbortOn*`; best effort: a replica
that is gone gets a `<target> unavailable: …` line, and the log summary and the verdict are still
written) and `<name>.log-summary.txt`
(`infra/load/log-summary.mjs`: the web processes' worst event-loop delay and how many 5 s samples
passed the 1 s Redis command timeout; web and worker warnings and errors counted by message, tRPC
path and cause chain; the entry's abnormal requests by status, termination state and request path,
and its warnings). Every run keeps one;
`run-script.test.ts` proves the storm run writes it from the stack's logs. Error kinds missing
from a `k6.json` were never counted (0).

**Exit status.** `run.sh` exits 0 only when every criterion of the scenario passed. It exits 1
when k6 failed (99: a threshold failed; any other status: the run did not complete) or a store
criterion failed (storm: `withinAdmitRate` false; hot seat: `oversell.oversold` true), 2 on a
usage error, and non-zero when any other step fails. `loadtest verdict` decides it on the host
from k6's status and the report (`apps/worker/src/load-test/verdict.ts`); the artifacts are written
first, and the stack is removed in every case, a failed start included (the cleanup is registered
before `up`). `run-script.test.ts` runs the real script with `docker` and `sleep` stubbed and
proves both paths.

The 2026-11-28 results below predate the verdict and the per-run names: their files
are named without a time, and the hot-seat k6 summaries call the possible stranded holds
`release_failures`.

## Scenarios and how each is judged

**Queue storm** (`k6/queue-storm.js`). The fixture's storm event is on sale with its queue open.
VUs ramp to `VUS` over 30 s and hold for 150 s. Each VU is one buyer with one session. It joins
once, re-joins at once (a refresh), then polls `queue.status` every 3 s, and every fourth poll of
a queued buyer is a re-join instead. Admitted buyers keep polling, as the event page does (the
poll is their heartbeat). The worker runs at `admitRate` 10 with `MAX_ACTIVE` raised to 10,000,
so `admitRate` is the only limit on admissions.

- _No 5xx, no transport errors_: k6 counts every 5xx by tRPC code (an entry 503/504 has none:
  `http_5xx_untyped`), and every transport failure (status 0) by k6's error code
  (`transport_dial_timeout` 1211, `transport_request_timeout` 1050, `transport_connection_refused`
  1212, `transport_connection_reset` 1220, `transport_other`). Both are k6 thresholds (`count==0`).
- _Refresh keeps the position_: a re-join answering a later position than the buyer's last one is
  a `refresh_position_regressions` count; it must stay 0.
- _Admissions never exceed `admitRate`_: `loadtest storm-report` reads every admission of the run
  from the event's admission log, which the admit script writes as it grants each one and keeps
  when the slot is later freed or reaped (ADR 0026); `admissions` is how many it read and
  `liveAdmissions` how many of them were still in the admitted set at the end. Two readings:
  `maxInAnySecond` (most admissions in any sliding one-second window, the strict reading, which
  must be ≤ `admitRate`) and `maxBucketExcess` (ADR 0008's former token-bucket bound, burst
  `admitRate` plus `admitRate` per second, over every run of consecutive ticks; ≤ 0 means it held),
  reported separately.

**Hot seat** (`k6/hot-seat.js`). 500 VUs, 60 s, on the fixture's 10 seats. The event is on sale
with its queue closed, so `queue.join` + `queue.status` admit each buyer at once. A buyer picks a
random one of the 10 seats and calls `booking.holdSeats`; after a refusal it waits 0.2–0.5 s and
tries again. For the first 40 s (`CHURN_SECONDS`) a winner releases the hold at once, which keeps
every seat contended and gives the relay traffic. After that a winner places an order (the mock
payment confirms it) and stops.

- _Zero oversell_ (the only correctness criterion): `loadtest hot-seat-report` reads one snapshot
  of Postgres after the saga settled. It establishes that, in the final state, no seat is on two
  live orders (`PENDING_PAYMENT`/`CONFIRMED`) and every `SOLD` seat is on exactly one
  `CONFIRMED` order. It does not detect two holds that overlapped on one seat during the run and
  were gone (released or expired) by the end: holds are not on orders, and the snapshot sees only
  what is left.
- _5xx_: recorded by tRPC code, not judged. The hot-seat script has no k6 threshold.
- _Possible stranded holds_: a failed release (`possible_stranded_holds`) leaves its seat held
  until the hold expires, because the script never retries it. Counted on its own, so the refusal
  split can be read against the seats churn could no longer offer.
- _Split, throughput, p95/p99_: k6 counts each hold by its domain code (`SEAT_UNAVAILABLE`,
  `BOOKING_BUSY`, `LIMIT_EXCEEDED`, other) and times it.

**Durability cost**: the hot-seat scenario, unchanged, with each NATS setting. The report reads
every outbox row created during the run, per service:

- _Relay publish step_: the relay publishes a tick's rows one after another, then sleeps 250 ms.
  So two consecutive `publishedAt` stamps less than 250 ms apart are one row's step: one PubAck
  round trip (where `sync_interval` shows) plus the `UPDATE` that marks the row. A larger gap is
  a tick boundary and is not counted.
- _Commit to publish_: `publishedAt - createdAt`, which includes the wait for the next poll.
- _Throughput_: rows published between the first and the last publish, per second, and the most
  in any one second.

## Results (2026-11-28)

The machine: Windows 10, Docker Desktop (WSL 2) with 8 CPUs and 15.6 GiB, everything on one
host, k6 included. Latencies are in ms: k6's own percentiles of `http_req_duration` (and of
per-call trends) for requests, and nearest-rank percentiles in the `loadtest` reports.

### Queue storm

| Run                                      | 5,000 VUs (the criterion)                                                                       | 1,000 VUs (scaled)               | 500 VUs (scaled)                 |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------- | -------------------------------- |
| Load                                     | ramp 30 s + hold 150 s, 190.1 s, 48,552 requests (255 req/s)                                    | 184.0 s, 33,315 requests (181/s) | 182.1 s, 23,011 requests (126/s) |
| All requests p50 / p95 / p99             | 4,306 / 29,255 / 54,631                                                                         | 2,052 / 3,601 / 4,758            | 645 / 1,683 / 2,067              |
| `queue.status` p50 / p95 / p99           | 5,158 / 8,087 / 9,030                                                                           | 2,224 / 3,592 / 3,787            | 713 / 1,696 / 2,077              |
| `queue.join` (first) p50 / p95 / p99     | 0 / 52,865 / 57,833 (failed dials time 0)                                                       | 770 / 18,782 / 21,253            | 18 / 169 / 460                   |
| Re-join (refresh) p50 / p95 / p99        | 925 / 8,283 / 9,100                                                                             | 736 / 3,086 / 3,874              | 27 / 318 / 478                   |
| 5xx                                      | **15,716 (32.4 %)**: 15,094 `SERVICE_UNAVAILABLE` 503 (31.1 %), 622 `INTERNAL_SERVER_ERROR` 500 | **7,090 (21.3 %)**, all 503      | 0                                |
| Transport errors                         | **15,165 (31.2 %)**: `dial: i/o timeout` and 60 s request timeouts                              | 0                                | 0                                |
| 4xx                                      | 0                                                                                               | 0                                | 0                                |
| Refresh checks / position regressions    | 2,931 / 0                                                                                       | 2,286 / 0                        | 714 / 0                          |
| Status polls answering `NOT_QUEUED`      | 36                                                                                              | 18                               | 1                                |
| Admissions (Redis) / ticks               | 1,958 / 196 (1,621 VUs saw `ADMITTED`)                                                          | 1,000 / 101 (every VU)           | 500 / 50 (every VU)              |
| Max per tick / max in any 1 s window     | 10 / **19**                                                                                     | 10 / **19**                      | 10 / 10                          |
| Shortest tick gap / bucket excess / mean | 999 ms / 0 / 9.94 per s                                                                         | 997 ms / 0 / 9.86 per s          | 1,000 ms / 0 / 9.95 per s        |
| `web` CPU half-way (one Node process)    | 106 %                                                                                           | 89 %                             | 25 %                             |

An earlier 5,000-VU run, before the 5xx were split by code, failed the same way (61,258 requests,
22,685 5xx, 12,203 transport errors, 19 admissions in one second). Its raw output was not kept.

What it shows:

- One `next start` process on this machine serves about 180–320 req/s. The storm offers about
  1,670 req/s at 5,000 VUs (one call per buyer per 3 s) and about 330 at 1,000. Beyond capacity,
  the event loop lags past the 1 s Redis command timeout (`REDIS_COMMAND_TIMEOUT_MS`), so queue
  calls fail fast as `SERVICE_UNAVAILABLE` (the designed Redis-outage answer), while Redis itself
  sat at about 8–12 % CPU. New connections then time out while dialling. The storm runs kept no
  logs, so the cause of their 500s is not recorded; `queue.join` is the only storm call that uses
  the database (the event lookup), and the hot-seat logs below show the `pg` pool timing out
  under load. At 500 VUs (about 167 req/s offered) nothing fails, but `queue.status` still takes
  about 0.7 s at the median with `web` at 25 % CPU.
- The ticker never admitted more than 10 in one tick, and the bucket bound held in every run
  (excess 0, mean ≤ 10/s). The periodic loop waits 1,000 ms after each pass, and Node's timer can
  fire a millisecond early. So two ticks 997–999 ms apart fall inside one sliding second: 10 + 9
  = 19. That breaks the strict reading of "never exceeds `admitRate`", not the ADR 0008 token
  bucket (burst `admitRate`).
- A refresh never moved a buyer back: 0 regressions in 5,931 checks across the three runs.

### Hot seat

Four runs, 500 VUs for 60 s on 10 seats, two per NATS setting. Run 1 of each came before the
runner kept log summaries; its k6 metrics and report are kept as the `-run1` files.

| Run                                      | `always` run 1                                                    | `always` run 2          | default run 1          | default run 2          |
| ---------------------------------------- | ----------------------------------------------------------------- | ----------------------- | ---------------------- | ---------------------- |
| Requests (req/s over about 62 s)         | 7,094 (114)                                                       | 5,678 (91)              | 6,112 (98)             | 5,932 (93)             |
| `holdSeats` calls (throughput)           | 6,020 (96.7/s)                                                    | 4,533 (72.6/s)          | 4,925 (79.0/s)         | 4,787 (75.4/s)         |
| `holdSeats` p50 / p95 / p99              | 3,872 / 5,900 / 6,298                                             | 4,255 / 6,538 / 8,504   | 4,215 / 6,559 / 7,774  | 4,629 / 7,396 / 7,773  |
| All requests p50 / p95 / p99             | 3,815 / 6,312 / 14,531                                            | 4,226 / 14,459 / 30,923 | 4,178 / 9,615 / 22,933 | 4,573 / 9,858 / 21,602 |
| Held (won)                               | 74 (1.2 %)                                                        | 57 (1.3 %)              | 41 (0.8 %)             | 63 (1.3 %)             |
| `SEAT_UNAVAILABLE`                       | 5,764 (95.7 %)                                                    | 4,258 (93.9 %)          | 4,124 (83.7 %)         | 3,991 (83.4 %)         |
| `BOOKING_BUSY`                           | 182 (3.0 %)                                                       | 218 (4.8 %)             | 760 (15.4 %)           | 733 (15.3 %)           |
| `LIMIT_EXCEEDED` / other refusals        | 0 / 0                                                             | 0 / 0                   | 0 / 0                  | 0 / 0                  |
| 5xx (all `INTERNAL_SERVER_ERROR`)        | 2 (0.03 %)                                                        | 51 (0.9 %)              | 83 (1.4 %)             | 49 (0.8 %)             |
| Releases ok                              | 64                                                                | 47                      | 31                     | 53                     |
| Possible stranded holds (failed release) | 2                                                                 | 7                       | 10                     | 8                      |
| Orders placed → seats sold               | 8 → 8                                                             | 3 → 3                   | 0 → 0                  | 2 → 2                  |
| Buyers not admitted (join/status failed) | 0                                                                 | 44                      | 73                     | 41                     |
| **Oversell check**                       | **none** (8 sold, 8 confirmed orders, 0 seats on two live orders) | **none** (3 / 3 / 0)    | **none** (0 / 0 / 0)   | **none** (2 / 2 / 0)   |

What it shows:

- No run oversold a seat. Every refusal was `SEAT_UNAVAILABLE` or `BOOKING_BUSY`; no hold failed
  any other way.
- The booking path is pool-bound. Each hold takes about 4 s at the median because 500 buyers
  share the web process's 10 `pg` connections. The log summaries show the pool's
  `timeout exceeded when trying to connect` and Prisma's `Unable to start a transaction in the
  given time`. Inside the booking transaction runner they become `BOOKING_BUSY` (as designed).
  Outside it the same timeouts are `INTERNAL_SERVER_ERROR` 500s: every 500 of `always` run 2 (49
  connect and 2 transaction-start timeouts) and of default run 2 (49 connect timeouts). They hit
  `booking.releaseHold` (the failed releases) and the admission calls (`queue.join`'s event
  lookup: the buyers not admitted); no hold failed that way.
- A release that failed with a 500 left its seat held until the hold expired (10 min; the script
  does not retry a release). That is why few seats sold: 7 of 10 seats in `always` run 2, and
  all 10 in default run 1, stayed held to the end, and everyone else got `SEAT_UNAVAILABLE`.
- `BOOKING_BUSY` was higher in both default-setting runs (15 % against 3–5 %). The booking
  path never waits on NATS (the relay publishes later), so this is run-to-run contention on the
  host, not a NATS effect. In default run 2 the k6 container itself was at about 90 % CPU
  half-way.

### Durability cost (relay, booking outbox)

The payment outbox published 0–8 rows per run, too few for percentiles. The notification outbox
wrote none.

| Run            | NATS                  | Rows published (pending left) | Publish step p50 / p95 / p99 (n) | Commit → publish p50 / p99 | Throughput (peak in 1 s) |
| -------------- | --------------------- | ----------------------------- | -------------------------------- | -------------------------- | ------------------------ |
| `always` run 1 | `sync_always`         | 154 (0)                       | 10 / 17 / 45 ms (81)             | 204 / 905 ms               | 3.0 rows/s (16)          |
| `always` run 2 | `sync_always`         | 110 (0)                       | 13 / 24 / 39 ms (60)             | 211 / 1,274 ms             | 2.1 rows/s (16)          |
| default run 1  | 2 min `sync_interval` | 72 (0)                        | 4 / 10 / 35 ms (45)              | 173 / 1,386 ms             | 2.8 rows/s (16)          |
| default run 2  | 2 min `sync_interval` | 120 (0)                       | 4 / 9 / 38 ms (61)               | 163 / 339 ms               | 2.2 rows/s (14)          |

What it shows:

- At the median, `sync_interval: always` adds about 6–9 ms to each publish on this machine (a
  step of 10–13 ms against 4 ms). The p99s overlap (35–45 ms), and so do the commit-to-publish
  times, which the 250 ms poll dominates.
- Throughput is the offered load, not the relay's limit: a few rows per second, at most 16 in
  any second. The relay never fell behind (0 pending). Estimated from the step alone, not
  measured: one relay publishing back to back at 13 ms per row would move at most about 65 rows
  per second with `always` (100 rows × 13 ms plus the 250 ms sleep per tick).
- ADR 0004 keeps `always` "unless the numbers say otherwise". These numbers do not say otherwise
  for this load, but the samples are small (45–81 steps per run), and they measure no saturated
  relay.

### Criteria

| Criterion                                                                                    | Result                | Measured                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Queue storm: 5k VUs, admissions never exceed `admitRate`, no 5xx, refresh keeps the position | **FAILED**            | At 5,000 VUs: 15,716 5xx (32.4 %) and 15,165 transport errors (31.2 %); 19 admissions in one second against `admitRate` 10 (per tick ≤ 10; bucket bound held, excess 0). Refresh kept the position: 0 regressions in 2,931 checks. Scaled to 500 VUs (the largest tested load one web process served without errors) all three hold: 0 5xx, 0 regressions, ≤ 10 per second. The admission readings cover the 1,958 admissions still live in Redis at the end, not the whole run. |
| Hot seat: zero oversell; split, throughput, p95/p99 reported                                 | **PASSED**            | 0 oversold seats in 4 runs, in the final database snapshot (transient overlapping holds are not detected). `always` run 2: 4,533 holds at 72.6/s, p95 6,538 ms, p99 8,504 ms; `SEAT_UNAVAILABLE` 93.9 %, `BOOKING_BUSY` 4.8 %, won 1.3 %. Not part of the criterion, but recorded: 0.03–1.4 % of all requests were 500s (pool timeouts), and 2–10 failed releases per run were possible stranded holds.                                                                          |
| Durability cost: hot seat at default and `always`, relay publish p50/p99 and throughput      | **PASSED** (recorded) | Publish step p50 / p99: `always` 10–13 / 39–45 ms, default 4 / 35–38 ms; throughput 2.1–3.0 rows/s, load-bound in every run.                                                                                                                                                                                                                                                                                                                                                     |
| Runs locally against Docker Compose; commands and results in the docs                        | **PASSED**            | `infra/load/compose.yaml`, `infra/load/run.sh`, this page and `load-test-results/`.                                                                                                                                                                                                                                                                                                                                                                                              |
| Results state load, latency, error rates by kind, and PASS/FAIL per criterion                | **PASSED**            | The tables above.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

The 5,000-VU storm stays **FAILED**. These results are a baseline for this single-web-process
local setup, not a capacity claim. Reaching the 5,000-VU target, with the 5xx and transport
errors explained and the admission limit checked against every admission of the run, is
[ticket 71](../../issues/71-queue-storm-5k-target.md).

## Results (2026-11-29, ticket 71: queue storm at 5,000 VUs)

The same machine as on 2026-11-28 (Windows 10, Docker Desktop on WSL 2 with 8 CPUs and
15.6 GiB, k6 on the same host). Every run is the storm at 5,000 VUs (ramp 30 s, hold 150 s,
`admitRate` 10, `MAX_ACTIVE` 10,000) with this ticket's code: the one-second admission window
(ADR 0026), the admission log read by the report, the log summary and the TCP counters. Latencies
are k6's own percentiles of `http_req_duration` in ms. Raw files are in
[`load-test-results/`](load-test-results/) under the names in the first row.

| Run                                                  | 1a: one web process, direct (the 2026-11-28 topology)                                                      | 1b: the same, again                                                                                   | 2: six web processes behind nginx, no per-process limit                | 3: six web processes behind HAProxy, 32 per process | 4: as 3, `infra/load/run.sh queue-storm` defaults (the criterion run) |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------- |
| Files `queue-storm-5000vu-…`                         | `1web-20261129T120817Z`                                                                                    | `1web-20261129T123101Z`                                                                               | `6web-20261129T121318Z`                                                | `6web-20261129T122021Z`                             | `6web-20261129T122456Z`                                               |
| Load                                                 | 190.1 s, 59,996 requests (316/s)                                                                           | 190.0 s, 58,800 requests (309/s)                                                                      | 190.0 s, 94,051 requests (495/s)                                       | 189.4 s, 88,542 requests (467/s)                    | 189.9 s, 81,442 requests (429/s)                                      |
| All requests p50 / p95 / p99                         | 5,273 / 22,879 / 54,886                                                                                    | 3,805 / 24,085 / 54,890                                                                               | 1,480 / 43,383 / 56,791                                                | 6,740 / 9,057 / 10,051                              | **8,000 / 9,597 / 10,036**                                            |
| `queue.status` p50 / p95 / p99                       | 5,477 / 7,992 / 9,322                                                                                      | 4,013 / 7,650 / 19,911                                                                                | 1,501 / 43,004 / 55,316                                                | 6,788 / 9,168 / 10,091                              | 8,054 / 9,644 / 10,053                                                |
| `queue.join` (first) p50 / p95 / p99                 | 0 / 54,424 / 58,965 (failed dials time 0)                                                                  | 0 / 53,913 / 58,963                                                                                   | 1,702 / 47,730 / 59,993                                                | 4,225 / 8,088 / 9,122                               | 4,565 / 9,292 / 9,505                                                 |
| Re-join (refresh) p50 / p95 / p99                    | 4,824 / 8,081 / 12,451                                                                                     | 3,048 / 6,477 / 19,291                                                                                | 1,366 / 42,896 / 56,397                                                | 6,680 / 8,997 / 9,855                               | 8,073 / 9,555 / 10,025                                                |
| 5xx                                                  | **21,495 (35.8 %)**: 18,860 `SERVICE_UNAVAILABLE` 503 (31.4 %), 2,635 `INTERNAL_SERVER_ERROR` 500 (4.4 %)  | **17,529 (29.8 %)**: 16,232 503 (27.6 %), 1,297 500 (2.2 %)                                           | **2,512 (2.7 %)**: 1,894 503 (2.0 %), 618 untyped 504 of nginx (0.7 %) | 0                                                   | **0**                                                                 |
| Transport errors                                     | **11,507 (19.2 %)**: 8,704 dial timeouts (14.5 %), 1,910 resets (3.2 %), 893 60 s request timeouts (1.5 %) | **12,988 (22.1 %)**: 9,693 dial timeouts (16.5 %), 2,308 resets (3.9 %), 987 request timeouts (1.7 %) | **589 (0.6 %)**, all 60 s request timeouts                             | 0                                                   | **0**                                                                 |
| 4xx                                                  | 0                                                                                                          | 0                                                                                                     | 0                                                                      | 0                                                   | 0                                                                     |
| Refresh checks / position regressions                | 4,836 / 0                                                                                                  | 5,350 / 0                                                                                             | 19,320 / **1**                                                         | 18,314 / 0                                          | **17,261 / 0**                                                        |
| Status polls answering `NOT_QUEUED`                  | 41                                                                                                         | 46                                                                                                    | 43                                                                     | 6                                                   | 13                                                                    |
| Admissions read (still live at end)                  | 1,960 (1,960)                                                                                              | 1,930 (1,930)                                                                                         | 1,900 (1,899)                                                          | 1,900 (1,900)                                       | **1,910 (1,910)**                                                     |
| Ticks / max per tick / max in any 1 s                | 196 / 10 / 10                                                                                              | 193 / 10 / 10                                                                                         | 190 / 10 / 10                                                          | 190 / 10 / 10                                       | 191 / 10 / **10**                                                     |
| Shortest tick gap / bucket excess / mean             | 1,000 ms / 0 / 9.96 per s                                                                                  | 1,000 ms / 0 / 9.90 per s                                                                             | 1,001 ms / 0 / 9.81 per s                                              | 1,003 ms / 0 / 9.87 per s                           | 1,000 ms / 0 / 9.81 per s                                             |
| VUs that saw `ADMITTED`                              | 1,442                                                                                                      | 1,701                                                                                                 | 1,744                                                                  | 1,764                                               | 1,786                                                                 |
| Event-loop delay: worst p99 / max (samples over 1 s) | 3,773 / 3,773 ms (18 of 37)                                                                                | 2,844 / 2,844 ms (17 of 38)                                                                           | 1,180 / 1,427 ms (7 of 257)                                            | 845 / 1,409 ms (4 of 254)                           | 511 / 1,258 ms (3 of 258)                                             |
| Web listen-queue overflows                           | 137,823                                                                                                    | 158,811                                                                                               | 27,054 (on five of the six)                                            | 0                                                   | 0                                                                     |
| CPU half-way                                         | web 114 %, k6 33 %, Redis 8 %                                                                              | web 116 %, k6 56 %, Redis 6 %                                                                         | web 77–140 % each, k6 56 %, entry 20 %                                 | web 82–100 % each, k6 55 %, entry 60 %              | web 75–116 % each, k6 48 %, entry 53 %                                |

Run 2's nginx entry (round-robin, kept-alive upstream connections, no limit per process) was
replaced by HAProxy after it; its configuration is not in the repository any more, its raw files
are.

### What causes the errors (measured)

Runs 1a and 1b reproduce the 2026-11-28 failure (32 % 5xx, 31 % transport errors then; 30–36 %
and 19–22 % now) and, with the log summaries and the TCP counters, attribute every kind:

- **503 `SERVICE_UNAVAILABLE`: the web process's own event loop, not Redis.** Every one is a
  `RedisUnavailableError` from the web process's Redis client (the logged causes add up to the
  k6 count: 18,878 against 18,860 in 1a, 16,240 against 16,232 in 1b), while Redis sat at 6–8 %
  CPU. The event loop stalled for up to 3.8 s (1a) and 2.8 s (1b), and about half of the 5 s
  samples had a stall over 1 s. A chain follows: a reply waiting behind the stall misses the 1 s
  command timeout (22 and 24 logged `command timed out after 1000 ms`); the lazy connection then
  destroys the shared client, which fails every command in flight on it (`Disconnects client`:
  5,874 and 5,437); and the new connection cannot finish its handshake within the 2 s connect
  timeout while the loop is still stalled (`connect timed out after 2000 ms`: 12,723 and 10,098;
  node-redis's own `Connection timeout`: 259 and 681), so every call in that window fails. The
  timeout misses are few; the teardowns and failed reconnects they set off are the bulk.
- **500 `INTERNAL_SERVER_ERROR`: the `pg` pool in `queue.join`'s event lookup.** 2,639 (1a) and
  1,301 (1b) logged `queue.join` failures `timeout exceeded when trying to connect`, the pool (10
  connections per process) not handing out a connection in time; k6 counted 2,635 and 1,297
  500s. `queue.join` is the only storm call that reads the database.
- **Dial timeouts: the web process's accept queue.** The web container's kernel dropped 137,823
  (1a) and 158,811 (1b) connection attempts because the listen queue was full (`ListenOverflows`
  = `ListenDrops`); a stalled event loop does not accept. A dropped SYN is retried, so the kernel
  counts more drops than k6 counts failed dials (8,704 and 9,693).
- **Connection resets: the web process closing connections.** Run 1b's web container sent 743
  resets by closing sockets with unread data (`TCPAbortOnClose`; k6 counted 2,308 resets). The
  rest are not counted separately; they are consistent with the kernel answering a request sent
  onto a kept-alive connection the process had already closed (Node closes an idle connection
  after 5 s; a VU sleeps 3 s, and its next request may wait behind the stall).
- **60 s request timeouts: requests not answered before k6 gave up.** 893 and 987, all first
  `queue.join` calls (every other call finished within 23 s; the join's p99 is 59 s, waiting for
  a pool connection behind the stalled loop); the web process logged 1,021 and 1,048
  `queue.join` failures `aborted`, the request torn down after the client left. k6 never saw
  those as 500s.

Scaling out alone (run 2) did not remove them. nginx handed each process every request it had
(about 3,000 in flight across six processes: throughput times mean latency), so each loop still stalled past 1 s (7 samples)
and the same chain gave 1,894 503s. The 618 untyped 5xx were nginx's own 504 after its 10 s
connect timeout (478 + 140 logged `upstream timed out while connecting`) to processes whose accept
queues overflowed (27,054 drops), and the 589 transport errors were requests k6 gave up on at
60 s (217 `queue.join` logged `aborted`). Its one position regression came with its one admission
that was no longer live at the end (1,900 read, 1,899 live), consistent with a buyer admitted while
its polls failed, reaped after 90 s, and queued at the back by its next re-join; the admission log
still counted that admission, which the 2026-11-28 report (live set only) would have missed.

What removed them (runs 3 and 4): HAProxy lets each process run at most 32 requests at a time and
queues the rest in the entry, as a serverless platform bounds the requests per instance. The
event loop's worst p99 stayed at 511–845 ms, no Redis call timed out, the pool never timed out,
and no connection was dropped. The cost is latency: the wait moved into the entry's queue, so
the median request took 6.7–8.0 s and the p99 about 10 s. Throughput is this host's: 429–467
requests/s with all 8 CPUs busy (six web processes at 75–116 % each, k6 and the entry about 50 %
each); 5,000 buyers polling every 3 s would offer about 1,670/s if answered at once. The margin is
thin: run 4 still had three 5 s samples with a stall over 1 s (worst 1.26 s), without a Redis call
timing out, so a slower host or a larger storm would bring the 503s back before the queue grew.
The entry's own health check (a `wget` with a 3 s timeout) waited in the same queue and gave up
31 times; it is not storm traffic.

The admission window held in every run: never more than 10 admissions in any sliding second,
over every admission of the run (1,900–1,960 read from the admission log), with the shortest tick
gap 1,000–1,003 ms and the mean 9.81–9.96 per second.

### Criteria (ticket 71)

| Criterion                                                                                     | Result     | Measured                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 5xx and transport errors at 5,000 VUs diagnosed by cause; every storm run keeps a log summary | **PASSED** | Each 503, 500 and transport-error kind attributed above from runs 1a, 1b and 2; every run's `log-summary.txt` and `netstat.txt` are in `load-test-results/`, and `run-script.test.ts` proves the storm run writes the summary.                                                                                                    |
| Every admission captured as it happens; the report judges the strict limit over all of them   | **PASSED** | The report reads the admission log (`admissions`, with `liveAdmissions` beside it); run 2 counted an admission no longer live. `report.test.ts` proves a freed, released and reaped admission still counts.                                                                                                                       |
| The strict one-second limit holds by construction                                             | **PASSED** | ADR 0026 replaces the token bucket with a sliding one-second window in the admit script; `queue-store-contract.ts` and `queue-service.test.ts` prove it with a controlled clock, ticks 997–999 ms apart included. Every run: max 10 in any second. These runs stamped the window with the caller's clock; see the rerun below.    |
| The 5,000-VU storm passes against the local stack, scaled out as needed (`run.sh` exits 0)    | **PASSED** | Run 4, `infra/load/run.sh queue-storm` with its defaults: exit 0, six web processes behind one HAProxy entry (32 requests per process), 0 5xx, 0 transport errors, 0 regressions in 17,261 refresh checks, at most 10 admissions in any second over 1,910. Latency is not a criterion: p50 / p95 / p99 8,000 / 9,597 / 10,036 ms. |

The 2026-11-28 verdict above stays **FAILED**: it is the result of one web process without an
entry, and runs 1a and 1b fail the same way today.

## Rerun (2026-11-29, PR #24 review: the window on Redis execution time)

The PR #24 review found that runs 1–4 stamped the admission window and the admission log with the
caller's timestamp, taken before Redis executed the admission. Two tickers sampling 1,000 ms apart
but executed 100 ms apart could then both be granted a full `admitRate`, while the log showed them
a second apart. The admit script now reads Redis `TIME` inside the script for both the window and
the log (ADR 0026, now Accepted). This run repeats run 4 with that code:
`infra/load/run.sh queue-storm` with its defaults, six web processes behind the HAProxy entry
(32 requests per process). Raw files: `queue-storm-5000vu-6web-20261129T132537Z.*`.

| Measure                                              | Run 4 (caller's clock)                 | Rerun (Redis execution time)                                                       |
| ---------------------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------- |
| Load                                                 | 189.9 s, 81,442 requests (429/s)       | 190 s, 64,692 requests (340/s)                                                     |
| All requests p50 / p95 / p99                         | 8,000 / 9,597 / 10,036                 | 10,700 / 13,590 / 14,349                                                           |
| `queue.status` p50 / p95 / p99                       | 8,054 / 9,644 / 10,053                 | 10,725 / 13,371 / 14,230                                                           |
| `queue.join` (first) p50 / p95 / p99                 | 4,565 / 9,292 / 9,505                  | 10,259 / 13,774 / 14,271                                                           |
| Re-join (refresh) p50 / p95 / p99                    | 8,073 / 9,555 / 10,025                 | 10,671 / 13,897 / 14,435                                                           |
| 5xx / transport errors / 4xx                         | 0 / 0 / 0                              | **0 / 0 / 0**                                                                      |
| Refresh checks / position regressions                | 17,261 / 0                             | **13,078 / 0**                                                                     |
| Status polls answering `NOT_QUEUED`                  | 13                                     | 7                                                                                  |
| Admissions read (still live at end)                  | 1,910 (1,910)                          | 1,890 (1,890), stamped by Redis                                                    |
| Ticks / max per tick / max in any 1 s                | 191 / 10 / 10                          | 189 / 10 / **10**                                                                  |
| Shortest tick gap / bucket excess / mean             | 1,000 ms / 0 / 9.81 per s              | 1,000 ms / 0 / 9.82 per s                                                          |
| VUs that saw `ADMITTED`                              | 1,786                                  | 1,769                                                                              |
| Event-loop delay: worst p99 / max (samples over 1 s) | 511 / 1,258 ms (3 of 258)              | 889 / 2,275 ms (10 of 280)                                                         |
| Web listen-queue overflows / resets sent             | 0 / –                                  | 0 / 40–49 per web process (`TCPAbortOnClose`), 745 by the entry (`TCPAbortOnData`) |
| CPU half-way                                         | web 75–116 % each, k6 48 %, entry 53 % | web 77–86 % each, k6 44 %, entry 51 %, load Redis 15 %                             |
| Verdict (`run.sh` exit status)                       | **PASSED** (0)                         | **PASSED** (0)                                                                     |

Result: **PASSED** on every storm criterion. There were no 5xx, no transport errors and no
position regressions, and at most 10 admissions fell in any sliding second over all 1,890 logged
admissions, now stamped on the clock that enforced the limit. The 2026-11-28 baseline stays
**FAILED**.

What differs from run 4, and what does not:

- Latency is higher (p50 10.7 s against 8.0 s) and throughput lower (340 against 429
  requests/s). Two causes are likely. Run-to-run variation on this host, which runs everything,
  is one. The other: the `pnpm infra:up` test stack (Postgres, Redis, the Redis REST proxy, NATS)
  was running beside the load stack during this rerun, sharing the 8 CPUs. Its REST proxy was at
  9 % CPU half-way. Whether run 4 had it running too is not recorded. Neither cause is in the
  admission path: `TIME` is one more call inside the admit script, once per tick, and the ticker
  is the only caller.
- The margin is thinner: 10 of 280 five-second samples had an event-loop stall over 1 s (worst
  2.3 s), against 3 in run 4. No Redis call timed out and nothing failed, but a slower host, or
  more load on this one, would bring the 503s back (see "What causes the errors").
- The containers sent some resets (the counts in the table), but k6 counted none, so none of them
  failed a request. Which connections they closed is not recorded.

## Known limits of these runs

- One host runs everything, k6 included. `WEB_REPLICAS` web processes behind one HAProxy entry stand
  in for Vercel's horizontal scaling, but they share the host's CPUs with k6, Postgres, Redis and
  the worker, so a result measures this machine, not production capacity. The 2026-11-28 runs
  used one web process and no entry.
- The hot seat's churn (release, then race again) is this suite's own design. It makes 10 seats
  generate enough holds and outbox rows to measure, so outcomes depend on when winners release.
- The 2026-11-28 admission check read live admissions only: a buyer reaped during the run (its
  polls kept failing for 90 s) had dropped out of the admitted set, so those readings could
  undercount. Since ticket 71 the report reads the admission log, every admission of the last
  30 minutes whether freed or not, so a storm run longer than 30 minutes would lose its earliest
  admissions.
- The hot-seat oversell check is one snapshot of the final database state. It cannot see two
  holds that overlapped on one seat and were gone by the end.
