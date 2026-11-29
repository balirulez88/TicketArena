# 71: Queue storm reaches the 5,000-VU target

**What to build:** the queue storm passes at 5,000 virtual users, with every admission of the run checked against the strict one-second limit. Ticket 39 recorded the 5,000-VU storm as **FAILED** on one local web process. That record stays as it is; this ticket explains the failure and closes the gap. Spec: Load tests; ADR 0008, ADR 0010, ADR 0013.

**Blocked by:** 39 (Load tests)

**Status:** done

**Completed:** 2026-11-29 on devflow/run-202611291140 (run 202611291140)

**Baseline:** [docs/operations/load-tests.md](../docs/operations/load-tests.md) (results of 2026-11-28; raw files in `docs/operations/load-test-results/queue-storm-5000vu.*`, `-1000vu.*`, `-500vu.*`).
- 5,000 VUs, 190 s, 48,552 requests: 15,716 5xx (32.4 %; 15,094 `SERVICE_UNAVAILABLE` 503, 622 `INTERNAL_SERVER_ERROR` 500), 15,165 transport errors (31.2 %; `dial: i/o timeout` and 60 s request timeouts).
- All requests p50/p95/p99: 4,306 / 29,255 / 54,631 ms.
- At most 19 live admissions in any sliding second against `admitRate` 10. No tick admitted more than 10 (shortest tick gap 999 ms); token-bucket excess 0.
- 1,000 VUs: 21.3 % 503. 500 VUs: no errors. The `web` process ran at 106 % CPU; Redis at 8–12 %.

**Tooling:** k6 only from the pinned `grafana/k6:2.4.0` image, which the user approved for ticket 39; no host install. The runs are local only (Docker Compose, `infra/load/`).

- [x] The 5xx and transport errors at 5,000 VUs are diagnosed by cause. The storm runner keeps a log summary for every run. The docs attribute each 5xx code (503, 500) and each transport-error kind to a measured cause, such as event-loop lag past the Redis command timeout, `pg` pool timeouts in `queue.join`'s event lookup, or connection backlog. A test proves that the storm run writes its log summary.
- [x] Every admission of a storm run is captured as it happens, not read once from the live set at the end: admissions that are later reaped or freed are counted too. The storm report judges the strict rolling one-second limit (`maxInAnySecond ≤ admitRate`) over that full history and states how many admissions it read. A test proves that an admission removed from the live set before the report still counts.
- [x] The strict one-second limit holds by construction. Two ticks less than 1,000 ms apart can never admit more than `admitRate` between them, so the 997–999 ms tick gaps of the baseline no longer give 19 in one second. A test proves it at the admission seam with a controlled clock. If that contradicts ADR 0008, a superseding ADR is proposed instead.
- [x] The 5,000-VU storm passes against the local stack, scaled out as far as needed, for example several `web` processes behind one local entry point, as Vercel would scale. `infra/load/run.sh queue-storm` exits 0, with 0 5xx, 0 transport errors, 0 refresh-position regressions, and `maxInAnySecond ≤ admitRate` over every admission. If it still fails, the result is recorded as FAILED with its measured values, the same as in ticket 39.

**Documentation deliverable (reviewed, not test-verified):** `docs/operations/load-tests.md` gets a new results section dated with the run. It covers the load applied, p50/p95/p99, error rates by kind, the error causes, the topology used (how many web processes), and pass or fail per criterion. The 2026-11-28 baseline and its FAILED verdict stay unchanged beside it.

**Review fixes (2026-11-29, PR #24):**
- The admission window and the admission log run on Redis execution time (`TIME` inside the admit script), not on the caller's `now`. A contract regression on both adapters covers ticks whose callers sampled a second or a minute apart but that Redis ran within one second.
- The log key's TTL is refreshed on every admitting tick.
- `netstat` collection is best effort and names a missing replica.
- The hot seat goes straight to one web process again.
- ADR 0026 is Accepted, and the three run questions are decided.
- The 5,000-VU storm was rerun with the corrected timestamps (docs/operations/load-tests.md).
