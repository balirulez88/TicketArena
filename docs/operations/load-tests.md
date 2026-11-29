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

| Service                      | What                                                                                                                                                                                                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `postgres`, `redis`, `nats`  | `extends` the services of `docker-compose.yml` (same images, health checks); NATS reads `NATS_CONF`, default `infra/nats/nats.conf`                                                                                                                                                           |
| `migrate`                    | `prisma migrate deploy` once, from the worker image                                                                                                                                                                                                                                           |
| `worker`                     | the production worker image (`infra/fly/worker/Dockerfile`), `ADMIT_RATE_PER_SECOND` / `MAX_ACTIVE` from the environment                                                                                                                                                                      |
| `web`                        | `next start` from `infra/load/web.Dockerfile`: **one** Node process with the default `pg` pool (10 connections), production mode; Vercel scales this horizontally, the local stack does not                                                                                                   |
| `web-metrics`                | the booking counters' Upstash-compatible REST endpoint, inside `web`'s network namespace: `parseServerEnv` accepts plain http only to `localhost`                                                                                                                                             |
| `loadtest` (profile `tools`) | `pnpm --filter @ticketarena/worker loadtest` from the worker image: `fixture` creates a run's events; `storm-report` and `hot-seat-report` judge the run from Redis and Postgres (`apps/worker/src/load-test/`, tested at its seam in `fixture.test.ts`, `report.test.ts`, `command.test.ts`) |
| `k6` (profile `tools`)       | `grafana/k6:2.4.0`, the only k6 used (never a host install), running `infra/load/k6/*.js`                                                                                                                                                                                                     |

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
`ADMIT_RATE_PER_SECOND`, `MAX_ACTIVE`, and `LOAD_TEST_RESULTS` (an absolute path) for where the
results go. Each run writes to [`load-test-results/`](load-test-results/) under its own name,
`<scenario>-<UTC time>` (a suffix when two start in the same second), so a rerun never overwrites a
recorded baseline: `<name>.k6.json` (k6's metrics), `<name>.report.json` (what the stores say),
`<name>.verdict.json` (pass or fail per criterion), `<name>.fixture.json`, `<name>.nats.txt`,
`<name>.stats.txt` (`docker stats` half-way) and `<name>.log-summary.txt` (web and worker
warnings and errors counted by cause, `infra/load/log-summary.mjs`). Error kinds missing from a
`k6.json` were never counted (0).

**Exit status.** `run.sh` exits 0 only when every criterion of the scenario passed. It exits 1
when k6 failed (99: a threshold failed; any other status: the run did not complete) or a store
criterion failed (storm: `withinAdmitRate` false; hot seat: `oversell.oversold` true), 2 on a
usage error, and non-zero when any other step fails. `loadtest verdict` decides it on the host
from k6's status and the report (`apps/worker/src/load-test/verdict.ts`); the artifacts are written
first, and the stack is removed in every case, a failed start included (the cleanup is registered
before `up`). `run-script.test.ts` runs the real script with `docker` and `sleep` stubbed and
proves both paths.

The results recorded below (2026-11-28) predate the verdict and the per-run names: their files
are named without a time, and the hot-seat k6 summaries call the possible stranded holds
`release_failures`.

## Scenarios and how each is judged

**Queue storm** (`k6/queue-storm.js`). The fixture's storm event is on sale with its queue open.
VUs ramp to `VUS` over 30 s and hold for 150 s. Each VU is one buyer with one session. It joins
once, re-joins at once (a refresh), then polls `queue.status` every 3 s, and every fourth poll of
a queued buyer is a re-join instead. Admitted buyers keep polling: the poll is their heartbeat, so
no admission is reaped and the report can read all of them. The worker runs at `admitRate` 10
with `MAX_ACTIVE` raised to 10,000, so `admitRate` is the only limit on admissions.

- _No 5xx_: k6 counts every 5xx by tRPC code, and every transport failure (status 0).
- _Refresh keeps the position_: a re-join answering a later position than the buyer's last one is
  a `refresh_position_regressions` count; it must stay 0.
- _Admissions never exceed `admitRate`_: `loadtest storm-report` reads every live admission from
  Redis (the admitted set scores each `jti` with `admittedAt + 30 min`). Two readings:
  `maxInAnySecond` (most admissions in any sliding one-second window, the strict reading, which
  must be ≤ `admitRate`) and `maxBucketExcess` (the token bucket's own bound from ADR 0008, burst
  `admitRate` plus `admitRate` per second, over every run of consecutive ticks; ≤ 0 means it held).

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

## Known limits of these runs

- One host runs everything, k6 included. A single web process stands in for Vercel's horizontal
  scaling, so the 5,000-VU result measures this machine's one process, not production capacity.
- The hot seat's churn (release, then race again) is this suite's own design. It makes 10 seats
  generate enough holds and outbox rows to measure, so outcomes depend on when winners release.
- The admission check reads live admissions only. A buyer reaped during the run (its polls kept
  failing for 90 s, the likely source of the `NOT_QUEUED` answers under overload) drops out of
  the admitted set, so the storm report can undercount admissions, never overcount them. A
  storm pass is therefore a pass for the admissions still live at the end; a pass for the whole
  run needs the full admission history (ticket 71).
- The hot-seat oversell check is one snapshot of the final database state. It cannot see two
  holds that overlapped on one seat and were gone by the end.
