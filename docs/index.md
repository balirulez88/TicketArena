# TicketArena: System Map

> Root of the architectural memory. Agents read this first; `/devflow:update-docs` keeps it
> current after every finished ticket. It describes the system **as it is today** plus the decisions
> still open.

## What the system does

TicketArena sells tickets for high-demand events. When an on-sale opens, demand can exceed
capacity by orders of magnitude within seconds. The system must:

1. **Absorb the spike** without the booking path or database falling over.
2. **Be fair**: admit buyers to checkout in a defensible order, not "whoever retries fastest".
3. **Never oversell**: a seat is sold at most once, even under concurrent attempts.
4. **Stay consistent across services**: payments and notifications happen exactly when a
   booking really committed, never for a rolled-back one.

## Architecture at a glance

```text
                 ┌───────────────────────── apps/web (Next.js App Router) ─────────────────────────┐
 Browser ──────► │  UI (React, Tailwind v4, shadcn/ui, Zustand)                                     │
  (tRPC client)  │  tRPC API ──► Waiting Room ──► Upstash Redis  (queue, admission tokens)         │
                 │           └─► Booking ──────► Neon Postgres (Prisma)                             │
                 │                                 └─ same TX ─► outbox_events                      │
                 └──────────────────────────────────────────────────────────────────────────────────┘
                                                    │ relay polls PENDING rows
                                                    ▼
                          apps/worker relay ──► NATS JetStream (MessageBus port)
                                          │                         │
                                          ▼                         ▼
                                  Payment service           Notification service
                                  (worker module)           (worker module)
```

The diagram shows the target of the [MVP spec](specs/ticketarena-mvp.md); "What exists today"
below shows what is built.

| Area                | Status                                                  | Map                                    |
| ------------------- | ------------------------------------------------------- | -------------------------------------- |
| Monorepo & modules  | scaffolded                                              | [architecture/](architecture/index.md) |
| Database & Prisma   | catalog, holds, orders, payment, notification, identity | [database/](database/index.md)         |
| Async messaging     | relay, consumer runner, recovery runbook                | [messaging/](messaging/index.md)       |
| Agent workflow & CI | operational                                             | [workflow/](workflow/index.md)         |
| Deployment & ops    | Vercel, Fly.io, Neon, Upstash; runbook; k6; local stack | [operations/](operations/index.md)     |
| Technical debt      | frozen record (from before devflow)                     | [technical-debt.md](technical-debt.md) |
| Learning notes      | one per ticket: decision, alternatives, Q&A             | [learning/](learning/index.md)         |
| Decisions (ADRs)    | 23 accepted                                             | [adr/](adr/index.md)                   |
| Feature specs       | MVP ready                                               | [specs/](specs/index.md)               |
| Domain vocabulary   | seeded                                                  | [glossary.md](glossary.md)             |

## What exists today

- Turborepo + pnpm monorepo: `apps/web`, `apps/worker`, `packages/db`, `packages/contracts`,
  `packages/booking`, `packages/identity`, `packages/messaging`, `packages/waiting-room`.
- `apps/web`: Next.js App Router with an end-to-end tRPC tracer (`health.check`), validated
  server env (`parseServerEnv`), shadcn/ui tokens on Tailwind v4. The database client is built on
  a procedure's first `ctx.db()` call, so requests that do not use it never need `DATABASE_URL`.
- Web UI: the public pages are served under `/en/...` and `/hu/...` (next-intl, `localePrefix`
  always, English the default; [ADR 0029](adr/0029-locale-prefixed-routes-with-next-intl.md)), and
  an unprefixed public path (`/`, `/events`, ...) redirects (307) to the same path under `/en`;
  `/admin` and `/api` stay outside the locale routing and in English. Texts come from
  `apps/web/messages` (`en.json` and `hu.json` both complete, Hungarian in the informal register),
  so `/hu` pages read in Hungarian; dates, times and prices are formatted with the page's locale
  (`lib/format.ts` `formatDateTime` / `formatPrice`; the amount and currency are unchanged, EUR
  stays EUR). One shared header and footer around every page, a language switch and a
  light/dark/system theme switch (`next-themes`) in the header, a home page `/[locale]` with up to
  three featured events, and event cards shared by the home page and `/[locale]/events`. An
  event's start is shown on its card and page in the venue's time zone with the zone's
  abbreviation (`formatEventStart`; [ADR 0031](adr/0031-utc-storage-venue-local-time.md)).
  `/[locale]/events` (search by event or venue name regardless of case and accents, filters for
  category, city, local date range and free seats, kept in the URL query string so a shared URL
  shows the same results; future events only, 20 at a time with "Load more events"; `events.list`
  answers `{ items, nextCursor }` in `(startsAt, id)` order) and `/[locale]/events/[eventId]`
  (reachable by its link even after the event started; venue, on-sale status, prices per section, a seat map
  drawn as the venue (section blocks with rows of seat-shaped native buttons with accessible names,
  CSS transitions on `data-status` that are off under reduced motion); up to 6 seats selectable in a Zustand store, server
  data via TanStack Query). The event page is also the queue room (join, position and ETA,
  `queue.status` polled every 3 s) and, once admitted, holds the selection with a countdown to
  `holdExpiresAt`, a release button and a distinct message per hold refusal (a reload restores a
  live hold through `booking.activeHold`). Once admitted, `queue.status` keeps polling as the
  heartbeat and the seat map follows the seat map stream, or polls every 3 s while the stream does
  not work. The live hold carries the checkout form (zod
  validated email and optional phone; one `idempotencyKey` per checkout attempt, reused on
  retries; distinct `HOLD_EXPIRED` and `IDEMPOTENCY_KEY_REUSED` messages), and a placed order is
  followed on the event page and at `/[locale]/orders/[orderId]`, polling `booking.getOrder` every 2 s until
  it is final. See [architecture/](architecture/index.md#web-ui) and
  [architecture/languages](architecture/languages.md).
- Load tests ([operations/load-tests](operations/load-tests.md)): k6 (`grafana/k6:2.4.0`) against
  the whole system under Docker Compose (`infra/load/compose.yaml`, its own project, no host ports;
  `infra/load/run.sh <scenario>`), outside the gate. The worker's `loadtest` command creates a run's
  events and judges it from Redis and Postgres. Recorded on 2026-11-28: the 5,000-VU queue storm
  **failed** on one local web process (32 % 5xx, 31 % transport errors, two ticks 999 ms apart
  admitting 19 in one second while the token bucket held), and passed scaled to 500 VUs; the hot
  seat oversold nothing in four runs (pool-bound at about 4 s per hold; pool timeouts outside the
  booking runner surface as 500s); `sync_interval: always` adds about 6 to 9 ms to the relay's
  median publish step. `run.sh` exits non-zero when a criterion fails (`loadtest verdict`).
  Recorded on 2026-11-29 (ticket 71): the 5,000-VU storm **passed** with six web processes behind
  one HAProxy entry that lets each process run at most 32 requests at once (0 5xx, 0 transport
  errors, at most 10 admissions in any second over all 1,910 admissions of the run), at the cost
  of about 8 s median latency queued in the entry on this 8-CPU host. The diagnosis behind it:
  an overloaded web process's event loop stalls past the 1 s Redis command timeout (503s), its
  `pg` pool times out in `queue.join` (500s) and its accept queue overflows (dial timeouts). The
  ticker now admits at most `admitRate` in any sliding second of Redis execution time by
  construction (ADR 0026), and the storm report reads every admission from the admission log,
  stamped by Redis.
- Admin: `/admin/login` checks `ADMIN_PASSWORD` and sets a signed `ta_admin` cookie (8 h); every
  attempt first takes the global admin limit (1 per 10 s, fails closed), and `/api/admin/logout`
  clears the cookie (a copied cookie stays valid until it expires). `proxy.ts` guards `/admin` and `adminProcedure` guards admin procedures (`UNAUTHORIZED`).
  `/admin` polls `admin.snapshot` every second: seats by status per event, orders by status,
  pending payments, queue length, active shoppers and the booking counters. `admin.runRace` races
  100 synthetic buyers for one demo seat (exactly one wins) and `admin.resetDemo` frees the demo
  event's seats and queue while keeping every order and ledger row (refused while a demo order
  awaits payment or a refund obligation is open); both touch only
  the `demo` event and are limited to 1 per 10 s globally. The snapshot also carries
  `deadlock_retry`, `late_delivery_refund`, outbox lag per service, the worker's consumer and DLQ
  figures (from its `/health` at the optional `WORKER_HEALTH_URL`) and `refund_pending_age_max`;
  `admin.feed` is the live feed (every outbox, identity's included, by cursor `(createdAt, id)`, with status, groupable by
  correlation id) and `admin.stuckRefunds` / `admin.retryRefund` list open refund obligations with
  their age and retry one in manual review. See
  [architecture/](architecture/index.md#admin-api).
- Identity: `proxy.ts` issues a signed `ta_session` cookie, the device identity; `IdentityService`
  resolves a `Principal` onto the tRPC context (`session.whoami`). Accounts
  ([ADR 0032](adr/0032-own-database-sessions-and-argon2id.md)): a visitor registers with email and
  password (12 to 128 characters, argon2id) and is signed in at once, unconfirmed; a user signs in
  (on several devices) and signs out. A sign-in issues a fresh `ta_auth` cookie (a random token
  whose SHA-256 is a row of `identity.user_sessions`, 30-day absolute expiry) and revokes the
  session the browser presented; `ta_session` alone authenticates nothing. A taken email is
  refused as `EMAIL_TAKEN`, a failed sign-in is `INVALID_CREDENTIALS` either way. Sign-in (20
  failures per IP per 15 min; after 5 failures for an email, one attempt per minute for it) and
  registration (5 per IP per hour) are rate-limited in Upstash (`RATE_LIMITED`) and fail closed
  while it is unavailable; signed-in sessions keep working. Pages
  `/[locale]/sign-in` and `/[locale]/register`; the header shows sign-in / register or the user
  with sign-out. Email confirmation: registration issues a single-use confirmation token (only its
  hash stored, valid 24 hours) and writes `user.verification_requested` (address and site-relative
  link `/<locale>/confirm-email?token=...`) to the identity outbox in the same transaction; the
  identity relay publishes it and the mock Notification service records exactly one email per
  message, duplicates included. `/[locale]/confirm-email` redeems the token with one conditional
  update (`account.confirmEmail`; of concurrent redemptions one wins, an invalid, expired, used or
  replaced token is `TOKEN_INVALID`), and a banner under the header lets a signed-in, unconfirmed
  user request a new link (`account.resendConfirmation`: invalidates earlier tokens, 1 per 60 s and
  5 per 24 h per user, `RATE_LIMITED` past it, fails closed without Redis, a no-op once confirmed).
  Password reset (ticket 88): `/[locale]/forgot-password` asks for a link
  (`account.requestPasswordReset`: 3 per email and 10 per IP within any 60 minutes, `RATE_LIMITED`
  past it, fails closed; then, for any address, known, unknown or malformed, one insert of
  `user.password_reset_request_received` into the identity outbox and the same answer, without
  reading the account, so neither the answer nor its timing tells whether it has one). In the
  background the worker's identity consumer (`identity-password-reset-request`, idempotent) gives
  a known address a single-use reset token (only its hash in `identity.password_reset_tokens`,
  valid 30 minutes) and `user.password_reset_requested` (link `/<locale>/reset-password?token=...`)
  in the identity outbox in one transaction, at most one per request even when it is delivered
  twice, mailed by the mock Notification service like a confirmation; an unknown address gets
  nothing. `/[locale]/reset-password` redeems it (`account.resetPassword`, 10 per IP within any 15
  minutes, fails closed) with the same conditional update,
  under the user's row lock, in one transaction that sets the password, revokes every session of
  the user and invalidates every other unused reset token; an unusable token is `TOKEN_INVALID`.
  On `/[locale]/account/security` a signed-in user changes the password with the current one
  (`account.changePassword`, a wrong one `INVALID_CREDENTIALS` and counted by the sign-in limits
  of the user's email; revokes every other session and invalidates every unused reset token, under
  the same lock) and signs out everywhere (`account.signOutEverywhere`, revokes every session). Both
  are `AUTH_REQUIRED` and change nothing when the browser's session ended while they waited for
  the lock; a change whose sign-in reservation ended first gets no verdict at all
  (`SERVICE_UNAVAILABLE`), and a current password verified only past it never costs the new
  password's hash. The reset limits are sliding windows on Redis's own clock (`TIME` in the
  script), so every web instance counts in one window; the sign-in and registration limits use
  the app clock.
  The mock mailbox (`/[locale]/mock-mailbox`, `GET /api/mock-mailbox`) lists the recorded emails
  with their confirmation and reset links for the holder of `MOCK_MAILBOX_SECRET` (header
  `x-mock-mailbox-key`, or a form that sets an httpOnly cookie); off (404) unless
  `MOCK_MAILBOX_ENABLED=true`, refused at start-up under any `VERCEL_ENV` or `VERCEL` and by the
  Vercel build, the key 32 to 256 visible ASCII characters, on only in the local
  stack, `.env.test` and the E2E build.
  See [architecture/](architecture/index.md#identity).
- `packages/db`: Prisma 7 on the Neon serverless adapter; the `outbox_events` table and the seeded catalog (venues with a city and IANA time zone, sections, rows, events with a UTC `startsAt` and a category, per-event seats, over three cities and four categories; the seeder is a separate `@ticketarena/db/seed` entry point, run by the worker's
  `db:seed` command, and a migration merges duplicate venue names before `venues.name` became unique). `events.list`, `events.get` and `seats.map` serve it, and the seat map stream sends an event's seat map as it changes ([ADR 0027](adr/0027-live-seat-map-over-server-sent-events.md)). The `holds` table backs
  `booking.holdSeats` / `booking.getHold` / `booking.activeHold` / `booking.releaseHold` (`packages/booking`), which write
  `seat.held` and `hold.released` outbox events; the worker's sweeper expires abandoned holds every 15 s and writes `hold.expired`, and expires unpaid orders at `paymentDeadline + 60 s` (`order.expired`, seats freed); `orders` and `order_lines` back `booking.placeOrder` / `booking.getOrder`, which write
  `order.placed`; envelope schemas live in `packages/contracts`.
- `packages/messaging` and `apps/worker`: the `MessageBus` port with its JetStream adapter, the outbox relay (one per service outbox: booking, payment, notification, identity; 250 ms, batch of 100; a full stream rejects publishes and the rows wait `PENDING`, measured as outbox lag; a row that fails permanently 5 times becomes `FAILED`, keeps its payload and history, releases its aggregate, raises the `/health` alert and is recovered by `outbox:requeue`, [ADR 0022](adr/0022-terminal-failed-outbox-events.md)), the consumer runner (the durable consumers of mock Payment, the booking saga, mock Notification, and Identity's reset link step on `user.password_reset_request_received`), consumer recovery (`consumer:recover` recreates a durable by ADR 0011's rules: ack floor, `processed_messages` checkpoint scan, earliest; `outbox:republish` re-sends `PUBLISHED` rows of a time range under their original ids; an hourly retention job deletes published outbox rows and `processed_messages` after 14 days; [runbook](messaging/consumer-recovery.md)), the sweeper, the waiting-room admission ticker and reaper, and the worker app with `/health` (Redis, `FAILED` outbox rows, and consumer lag, pending acks, redeliveries, DLQ size and oldest age).
- `packages/waiting-room`: `QueueService` with the `QueueStore` port, its node-redis and Upstash
  REST adapters (the same atomic Lua scripts and key layout, configurable key prefix, one shared
  contract suite run against both) and the schedule `AdmissionPolicy`; served as
  `queue.join` / `queue.status` / `queue.leave` over `REDIS_URL`, with the admission token (JWT, `ADMISSION_SECRET`) gating `booking.holdSeats` (node-redis, every call bounded: a Redis outage fails queue calls fast with `SERVICE_UNAVAILABLE`, issues no admission, skips only the token's revocation lookup, and never stops booking or the worker; choosing Upstash in
  production belongs to deployment). The worker's admission ticker (1 s) and slot reaper (15 s, in
  bounded calls of at most 100 slots, up to 50 per event per pass) run on the same store. See
  [architecture/waiting-room](architecture/waiting-room.md).
- Catalog cache ([architecture/catalog-cache](architecture/catalog-cache.md),
  [ADR 0030](adr/0030-catalog-read-through-cache.md)): `events.get` and the unfiltered first page
  of `events.list` read through Redis (filtered queries and later pages read Postgres), so a fresh stored answer needs no database query; it expires after `CATALOG_CACHE_TTL_MS`
  (default 30 s) and nothing invalidates it, so a re-seed shows up after at most one expiry; the keys carry a version (`catalog:v3:...`), so an answer of an older shape is never served. Seat
  state, holds, orders and the waiting room are never cached. The cache never fails a catalog
  request: when Redis is unavailable, slow or refuses the command, the procedure answers from
  Postgres and logs the skip.
- Local stack ([operations/local-stack](operations/local-stack.md)):
  `docker compose -f infra/local/compose.yaml up --build` starts the whole app locally (Postgres,
  Redis, NATS, migrate, seed, worker, web on `127.0.0.1:${WEB_PORT:-3000}`), as its own Compose
  project with no other host ports.
- Deployment ([operations/](operations/deployment.md)): `.github/workflows/deploy.yml` runs after
  CI passes on `main`: `prisma migrate deploy` on the direct Neon URL, then the web app to Vercel
  (git deployments off in `apps/web/vercel.json`; `parseServerEnv` refuses a direct Neon URL, so
  the web app runs on `adapter-neon` over the pooled one) and the worker to Fly.io
  (`infra/fly/worker`). NATS is its own Fly app on a volume (`infra/fly/nats`, `sync_interval:
  always`); neither Fly app is public, the worker reaches NATS over the private network. A target
  whose secrets are missing is skipped, not failed; the one-time setup is a runbook. Nothing is
  deployed yet.
- Structured logging: each app injects a `pino` logger; booking, the relay and the consumer runner log with a child logger bound to `correlationId`/`causationId` (plus `holdId`, `orderId`, `paymentId`), and both app loggers redact buyer email and phone, and credentials (passwords, tokens, hashes), from every line, serialized errors included. See [architecture/](architecture/index.md#logging-and-ids).
- Quality gate: Biome (warnings fail), strict `tsc`, Vitest, plus a clean secret-free build and a Playwright E2E suite, enforced by devflow runs and CI ([workflow/](workflow/index.md)).
- Executor: devflow only. The one used before it left `main` with [ADR 0028](adr/0028-devflow-replaces-harness-v1.md); its [record](workflow/harness-v1.md) stays.

A buyer can hold up to 6 seats per event in one all-or-nothing action (the limit counts held, in-checkout and sold seats, enforced under a per-buyer advisory lock) release a hold to free its seats at once (an abandoned hold frees them after 10 minutes: an expired hold's seats count as free for anyone, and the sweeper expires it), and place an order for the hold (idempotent per checkout key: a retried, concurrent or later replayed checkout yields the same single order, and a key reused for a different request is `IDEMPOTENCY_KEY_REUSED`); the mock Payment service captures it and the booking saga confirms the order (`CONFIRMED`, seats `SOLD`, ledger `APPLIED`) and the mock Notification service records one confirmation per channel. An order never paid expires at its payment deadline plus a 60 s settlement grace: its in-checkout seats are freed in that same transaction (never earlier, not even when the hold's own expiry passes) and the buyer gets an expiry email. Concurrent holds on one seat yield exactly one winner; visibly taken seats are refused by a lock-free snapshot, and the web app counts each hold's and order's outcome per event in Upstash Redis (`hold_ok`, `seat_unavailable`, `race_lost`, `limit_exceeded`, `deadlock_retry`, `booking_busy`) best-effort: a failed or lost increment never fails or delays a booking. Holding seats and placing an order never hang under contention: each transaction runs with `lock_timeout` 3 s and `statement_timeout` 5 s, a deadlock, lock timeout or serialization failure retries the whole transaction up to 3 times with jitter (`deadlock_retry`), and saturation or exhausted retries are a retryable `BOOKING_BUSY` (`booking_busy`, tRPC `TOO_MANY_REQUESTS`), while other failures stay internal errors. A buyer can join an event's waiting room, see their position and estimated wait, keep their position on a refresh or re-join (a re-join while admitted reports `ADMITTED` and keeps the admission), and leave; buyers who join before the on-sale get random positions ahead of everyone who joins later, who queue in arrival order; before the queue opens `join` says when it opens and admits no one, and after it closes `join` admits at once (`ADMISSIBLE`). No seat can be held before an event's on-sale (`NOT_ON_SALE`). The worker admits buyers from the queue head every second, at most `admitRate` per second (burst `admitRate`) and never beyond `maxActive` active shoppers per event (worker configuration, defaults 10 and 100); an admitted buyer's `queue.status` reports `ADMITTED`, keeps its slot alive and hands the browser a signed admission token (httpOnly cookie `ta_adm_<eventId>`, valid 30 minutes from admission), and the slot frees, revoking the admission, when the buyer leaves, places an order, or is reaped (idle over 90 s or admission older than 30 min). Holding seats requires that token for the same session and event with its admission still live (else `FORBIDDEN`); only while Redis is unreachable is the revocation lookup skipped, so a revoked token can stay usable until its expiry (at most 30 minutes) while no new admission is issued (ADR 0008 amendment); checkout of a valid hold does not, so an admission expiring mid-checkout breaks nothing. A definitively failed payment (`+fail@`: `payment.failed` with `final: true`) cancels a `PENDING_PAYMENT` order with no applied payment (`CANCELLED`, its seats freed in that transaction) and the buyer gets a cancellation email; a failed attempt that is not final is logged and counted (`payment_attempt_failed`) and leaves the order open until its deadline. A payment captured after the deadline (`+late@`) is never kept: the saga expires the order, frees its seats (never reclaiming them for that payment) and records a refund obligation (`REFUND_REQUESTED` ledger row plus `payment.refund_requested`) in one transaction; a capture on an expired, cancelled or confirmed order, or with a mismatched amount or currency, gets the same obligation (a second charge, `+double@`: two payment ids, exactly one `APPLIED`, the other refunded once, AT-21; an on-time capture delivered after the order expired is counted as `late_delivery_refund`, AT-18, while one delivered before the sweeper expires it confirms, AT-19: on time is capture time, and the 60 s grace is best-effort), and a capture whose order no longer exists is refunded once per payment id instead of being poisoned, its obligation kept as an orphan refund obligation (one per payment id, independent of outbox retention) that `payment.refunded` closes. The mock Payment service executes each refund obligation exactly once per payment id (one `payment.refunds` row even for duplicate requests, AT-23, each duplicate re-announcing that refund with `payment.refunded`, so a lost confirmation is recovered) and the saga then records the ledger row (or orphan obligation) as `REFUNDED`. The buyer is told when the refund is initiated and when it completes (email, plus SMS when a phone was given), and every final outcome (confirmed, cancelled, expired, refund initiated, refund completed) yields exactly one notification record per channel even under duplicate delivery (AT-43). No refund obligation is forgotten: the worker's reconciler (every 5 min) re-emits `payment.refund_requested` for a ledger row or orphan obligation whose last request is 10 minutes old, counting `refundAttempts`, and after 3 unanswered re-emits moves it to `MANUAL_REVIEW`, from which `BookingService.retryRefund` brings it back; `refundPendingAgeMax` measures `refund_pending_age_max` for the dashboard, which lists the open obligations with their age and retries one in manual review. Remaining features arrive as tickets split from the
[MVP spec](specs/ticketarena-mvp.md) by `/devflow:to-tickets`.

## Decisions

The `/grill-me` session settled every former open decision; see the
[MVP spec](specs/ticketarena-mvp.md) and [ADRs 0004–0013](adr/index.md):

| Former open decision        | Settled by                                                                                                                                                                                                                                                                       |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Broker                      | NATS JetStream behind `MessageBus` ([0004](adr/0004-nats-jetstream-message-bus.md))                                                                                                                                                                                              |
| Outbox relay hosting        | Polling relay in one worker app on Fly.io ([0013](adr/0013-deployment-topology.md))                                                                                                                                                                                              |
| Admission order and rate    | Random pre-queue, then FIFO; one-second window + `maxActive` ([0008](adr/0008-waiting-room-admission.md), [0026](adr/0026-strict-one-second-admission-window.md))                                                                                                                |
| Queue position delivery     | Client polling every 3s ([0008](adr/0008-waiting-room-admission.md))                                                                                                                                                                                                             |
| Seat holds, oversell        | Postgres rows, ordered `FOR UPDATE`, buyer advisory lock ([0005](adr/0005-postgres-seat-state-row-locks.md))                                                                                                                                                                     |
| Payments, idempotency       | Simulated provider, saga + ledger, three layers ([0006](adr/0006-booking-saga-payment-ledger.md), [0007](adr/0007-three-layer-idempotency.md))                                                                                                                                   |
| Identity                    | Anonymous sessions behind `IdentityService` ([0012](adr/0012-identity-service-seam.md)); accounts with own database sessions ([0032](adr/0032-own-database-sessions-and-argon2id.md)); reset intake in the worker ([0033](adr/0033-identity-reset-intake-runs-in-the-worker.md)) |
| Deployment and load testing | Vercel, Neon, Upstash, Fly.io; k6 locally ([0013](adr/0013-deployment-topology.md))                                                                                                                                                                                              |

## Open decisions

No product decision is open for the MVP. Phase-2 topics (authentication, payment retry UI,
provider reconciliation, dynamic queue activation, bot mitigation) are listed under "Out of Scope"
in the spec. Engineering decisions still open:

| Open decision                               | Where it is decided                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The rejected branch on the public remote    | A maintainer decision (ticket 52 was closed as obsolete on 2026-11-28 with the frozen harness): preserve evidence, check for sensitive data, then the maintainer explicitly approves removing it (TD-059). The evidence backup must first move off the failing `E:` drive; removal is decided after that. devflow never pushes rejected work ([ADR 0028](adr/0028-devflow-replaces-harness-v1.md)) |
| Harness guarantees devflow does not replace | Open: the Docker sandbox trust boundary, the mechanical RED check and the content inspection before a push are not replaced after harness v1 left `main` ([ADR 0028](adr/0028-devflow-replaces-harness-v1.md)). Each is either given up or rebuilt in devflow; a separate decision                                                                                                                 |
