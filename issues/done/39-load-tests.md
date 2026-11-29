# 39: Load tests (k6)

**What to build:** capacity and durability claims are backed by repeatable load tests and recorded results. Spec: Load tests; ADR 0004.

**Blocked by:** 31, 54, 55, 56, 57 (ticket 12 was split into 54–57; every part must be done)

**Status:** done

**Completed:** 2026-11-28 on devflow/run-202611282016 (run 202611282016)

**Tooling:** the user approved (2026-11-28) pulling and running the official `grafana/k6` Docker image (pulled: `grafana/k6:2.4.0`, k6 v2.4.0; pin that tag); k6 runs from that image against the local TicketArena stack (Docker Compose), not from a host install.

- [ ] Queue storm: 5k virtual users join one event → admissions never exceed `admitRate`, no 5xx, refresh keeps the position.
- [ ] Hot seat: 500 virtual users on 10 seats → zero oversell in the database; report the `SEAT_UNAVAILABLE`/`BOOKING_BUSY` split, throughput and p95/p99.
- [ ] Durability cost: run the hot-seat scenario with NATS `sync_interval` at the default and at `always`, and record relay publish p50/p99 and throughput.
- [ ] Runs locally against Docker Compose; commands and results are recorded in the docs.
- [ ] The recorded results state, per scenario, the load applied (virtual users, duration, requests), latency (p50/p95/p99), error rates by kind, and which criterion above passed or failed with its measured value; a failed criterion is recorded as failed, not hidden.

**Review fixes (2026-11-29, PR #23):**
- `infra/load/run.sh` exits non-zero on a failed run: k6 failed, `withinAdmitRate` false, or `oversell.oversold` true (`loadtest verdict`). The artifacts are still written. The cleanup is registered before `up`. Every run writes its own `<scenario>-<UTC time>` files.
- The hot-seat script has no 5xx threshold. 5xx are recorded, and zero oversell in the final database state is the criterion. Failed releases are counted as possible stranded holds.
- Proven by `verdict.test.ts` and `run-script.test.ts`.
- The six run questions were decided in `.devflow/questions.md`.
- Reaching the 5,000-VU storm target is ticket 71.
