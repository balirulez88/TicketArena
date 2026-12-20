# Deployment and operations

[← Operations](index.md) · [← System map](../index.md)

The live demo follows [ADR 0013](../adr/0013-deployment-topology.md): the web app on Vercel, the
worker and NATS on Fly.io, Postgres on Neon and Redis on Upstash. Everything needed to deploy is in
the repository; the accounts, apps and secrets are created once by a human
([one-time setup](#one-time-setup-runbook)).

## Topology

| Component      | Runs on                          | Defined by                                                                | Deployed by                                   |
| -------------- | -------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------- |
| `apps/web`     | Vercel (project root `apps/web`) | `apps/web/vercel.json`                                                    | `.github/workflows/deploy.yml`, job `web`     |
| `apps/worker`  | Fly.io app `ticketarena-worker`  | `infra/fly/worker/` (`fly.toml`, `Dockerfile`, `Dockerfile.dockerignore`) | `.github/workflows/deploy.yml`, job `worker`  |
| NATS JetStream | Fly.io app `ticketarena-nats`    | `infra/fly/nats/` (`fly.toml`, `nats.conf`, `Dockerfile`)                 | by hand (`fly deploy`, rarely changes)        |
| Postgres       | Neon                             | `packages/db/prisma/migrations`                                           | `.github/workflows/deploy.yml`, job `migrate` |
| Redis          | Upstash                          | none (keys are created by the apps)                                       | n/a                                           |

Connections:

- **Web → Neon** over the **pooled** endpoint (`ep-…-pooler.<region>.aws.neon.tech`) with the
  Neon serverless driver (`@prisma/adapter-neon`, `DATABASE_DRIVER` default `neon`). Each Vercel
  function instance opens its own connections, so it must go through Neon's PgBouncer.
- **Migrations → Neon** over the **direct** endpoint (no `-pooler`): `prisma migrate deploy`
  takes a session-level advisory lock, which a transaction-mode pooler cannot hold.
- **Worker → Neon** over the direct endpoint with `pg` (one small, long-lived TCP pool).
- **Worker → NATS** over Fly's private IPv6 network (6PN) as `nats://ticketarena-nats.internal:4222`.
  Neither Fly app has a `[http_service]` or `[[services]]` table, so neither has a public address;
  NATS listens on `[::]` and is reachable only from apps in the same Fly organization. Every
  app in that organization shares the network, so NATS also requires a client token
  (`authorization { token: $NATS_TOKEN }` in `infra/fly/nats/nats.conf`, from a Fly secret);
  the worker sends the same `NATS_TOKEN`, and `parseWorkerEnv` refuses a `*.internal`
  `NATS_URL` without one. The monitoring port (health check) needs no token.
- **Web and worker → Upstash.** The web app's booking counters and its admin and catalog rate
  limiters use the Upstash REST API (`UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`). The waiting-room
  queue (web and worker) and the worker's saga counters use node-redis over Upstash's TLS Redis
  endpoint (`REDIS_URL=rediss://default:<token>@<host>:6379`), the same database and keys. This
  split amends ADR 0013's "REST adapter in web and worker", as accepted in
  [ADR 0025](../adr/0025-node-redis-over-tls-for-the-queue.md).

NATS: JetStream stores on the Fly volume `nats_data` mounted at `/data` (`store_dir:
/data/jetstream`), with `sync_interval: always` (fsync every write, as locally) and
`max_file_store: 768MB` below the 1 GB volume. Local and CI keep using `infra/nats/nats.conf`;
the durability settings must stay the same in both files.

Single points of failure (accepted in ADR 0013): one NATS node and one worker machine. A NATS or
worker outage delays payments, notifications, expiry and admissions; it never decides a seat,
and the outbox keeps every event until the relay publishes it.

## Configuration and secrets

Every app validates its configuration with zod at its boundary and fails fast naming the
offending variable; packages never read `process.env`.

| Boundary                      | Validator                                                      | Production-specific rules                                                                             |
| ----------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Web (Vercel functions)        | `parseServerEnv` and its slices (`apps/web/src/server/env.ts`) | `DATABASE_URL` on a `*.neon.tech` host must be the `-pooler` endpoint; Upstash REST URL must be https |
| Worker (Fly machine start-up) | `parseWorkerEnv` (`apps/worker/src/env.ts`)                    | `NATS_URL` `nats://`/`tls://`; `REDIS_URL` `redis://`/`rediss://`                                     |
| Migrations (deploy workflow)  | shell guard in the `migrate` job                               | `DATABASE_URL_UNPOOLED` must be a Postgres URL and not a `-pooler` host                               |

Where each secret lives (also listed, without values, at the end of `.env.example`):

| Variable                                                  | Vercel (web) | Fly `ticketarena-worker`                       | GitHub secret | Notes                                                            |
| --------------------------------------------------------- | ------------ | ---------------------------------------------- | ------------- | ---------------------------------------------------------------- |
| `DATABASE_URL`                                            | pooled       | direct (`fly secrets`)                         |               | Neon                                                             |
| `DATABASE_URL_UNPOOLED`                                   |              |                                                | direct        | migrations only                                                  |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`      | yes          |                                                |               | metrics, admin and catalog rate limiters                         |
| `VERCEL`                                                  | by Vercel    |                                                |               | `1` turns the catalog rate limit on; see setup step 6            |
| `REDIS_URL`                                               | `rediss://…` | `rediss://…` (`fly secrets`)                   |               | waiting-room queue                                               |
| `SESSION_SECRET`, `ADMISSION_SECRET`                      | yes          |                                                |               | ≥ 32 bytes each, `openssl rand -hex 32`, distinct                |
| `ADMIN_PASSWORD`                                          | yes          |                                                |               | ≥ 12 characters                                                  |
| `NATS_TOKEN`                                              |              | yes (`fly secrets`), and on `ticketarena-nats` |               | ≥ 32 characters, `openssl rand -hex 32`, same value on both apps |
| `MOCK_MAILBOX_ENABLED`, `MOCK_MAILBOX_SECRET`             | **never**    |                                                |               | development and E2E only; see [Mock mailbox](#mock-mailbox)      |
| `NATS_URL`, `PORT`, `ADMIT_RATE_PER_SECOND`, `MAX_ACTIVE` |              | `[env]` in `fly.toml` (not secret)             |               |                                                                  |
| `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`      |              |                                                | yes           | Vercel CLI                                                       |
| `FLY_API_TOKEN`                                           |              |                                                | yes           | `fly tokens create deploy -a ticketarena-worker`                 |

## Deploy workflow

`.github/workflows/deploy.yml` (separate from `ci.yml`, which stays the quality gate) starts when
`CI` completes successfully for a **push** to `main` of this repository, or by hand
(`workflow_dispatch`) on `main`. It runs:

1. `gate`: first resolves the one commit this run may deploy
   (`apps/worker/src/deploy/deploy-target.ts`, run with plain `node`): the current tip of `main`,
   and only if the latest CI run of a push of that exact commit passed. A re-run of an old CI run
   is skipped with a notice, since migrations never roll back and older code would land on a newer
   schema; a manual run fails if its commit's CI is pending, failed, missing, or if `main` moved
   meanwhile. Every later job checks out that pinned commit (`needs.gate.outputs.sha`) and, right
   before it changes production, re-checks it with the same script (`EVENT_NAME: recheck`): a
   partial re-run ("Re-run failed jobs") keeps the old gate's outputs, so a job re-run after a
   newer deployment fails instead of shipping the older commit. Then the gate
   checks which targets have their secrets. A target whose secrets are absent is skipped with a
   notice, so the workflow is green (not red) before the setup below or on a fork.
2. `migrate`: `prisma migrate deploy` with `DATABASE_URL_UNPOOLED`.
3. `web` and `worker`, both `needs: [gate, migrate]`, so neither runs unless the migrations
   succeeded: `vercel pull` / `vercel build --prod` / `vercel deploy --prebuilt --prod`, and
   `flyctl deploy --ha=false` with the worker's files.

Vercel's own git deployments are disabled (`git.deploymentEnabled: false` in `vercel.json`), so a
push cannot deploy the web app before its migrations. `vercel.json` also sets the build command
to `pnpm --filter @ticketarena/db db:generate && pnpm run build`, because the Prisma client is
generated, not committed. One deployment runs at a time (`concurrency: deploy-production`).

Migrations must stay backward compatible with the running code for the minutes between `migrate`
and the new web and worker versions going live (expand first, contract in a later deploy).

`apps/worker/src/deploy-config.test.ts` and `apps/web/src/deploy-config.test.ts` pin these
properties (volume and `store_dir`, `sync_interval`, no public services, the worker's NATS URL and
health check, the job order, `vercel.json`), and run the worker's `[env]` plus sample secrets
through `parseWorkerEnv`.

### Seat map stream

The [seat map stream](../architecture/index.md#seat-map-stream) is the only route with long
connections. What it needs on Vercel:

- **Time limit:** the route sets `maxDuration` to 300 s, the most the Hobby plan allows; streamed
  responses count. The server closes each connection after 240 s.
- **Cancellation:** Vercel ends a function when its client disconnects only if the route opts in.
  `functions` in `vercel.json` sets `supportsCancellation` for this one route file. **Not verified
  until the first deploy:** Vercel's documentation shows no App Router example for this key. Check
  it then by closing the only open stream: the instance's seat queries must stop within a second or
  two, not at the connection's 240 s deadline.

The route's own function settings may put it in a separate Vercel function with its own database
pool. The catalog limit is shared either way, because it counts in Upstash.

### Mock mailbox

The mock mailbox (`/<locale>/mock-mailbox` and `GET /api/mock-mailbox`, see
[Identity](../architecture/index.md#identity)) shows the emails the mock Notification service
recorded, with working confirmation links. It is for the local stack, `.env.test` and the isolated
E2E build only, and no deployment may enable it. Two checks enforce that:

- **At build time**, with no condition: `vercel.json`'s `buildCommand` first runs
  `node src/deploy/mock-mailbox-build-check.ts`, which fails the build (in the deploy workflow's
  `vercel build`, with the environment `vercel pull` fetched) when `MOCK_MAILBOX_ENABLED` is set to
  anything but `false`, naming the variable. This needs no Vercel system variable, so it holds
  whatever the project exposes. `deploy-config.test.ts` asserts the build command runs it.
- **At start-up**: `parseServerEnv` (and `parseMockMailboxEnv`, which the web app runs in
  `instrumentation.ts`) refuses `MOCK_MAILBOX_ENABLED=true` whenever `VERCEL_ENV` or `VERCEL` is
  set, whatever the value, naming `MOCK_MAILBOX_ENABLED`. Vercel's functions see those only when
  the project exposes its system environment variables (setup step 6), hence the build check.

Left unset it is off, and the page and endpoint answer 404; a leftover `MOCK_MAILBOX_SECRET` is then
not checked and never stops the app. `deploy-config.test.ts` also asserts that `vercel.json`, the
deploy workflow and the Fly configurations set neither mailbox variable, and that `vercel.json`
sets no environment at all. Do not add the variables to the Vercel project.

### Password hashing

Registration and sign-in hash with `@node-rs/argon2`, a native module that loads a prebuilt binary
for its platform ([ADR 0032](../adr/0032-own-database-sessions-and-argon2id.md)). Vercel's
functions run on linux-x64 with glibc, so `next.config.ts` keeps the package external and traces
the `@node-rs/argon2-linux-x64-gnu` binary into the API route (`outputFileTracingIncludes`);
`deploy-config.test.ts` pins both and that the lockfile installs that binary on Linux. CI's
Build and E2E job then reads the real production build's trace of the API route
(`node tooling/argon2-trace.mjs` after `pnpm verify:build`) and fails unless it lists that binary
and the file exists. **Not verified until the first deploy:** sign in on the deployment (runbook
step 8).

### Refund cutover

The refund obligation migrations (`20261127000000_orphan_refund_obligations`,
`20261128000000_refund_reconciler`) are staged, because the previous worker keeps running after
`migrate` until `worker` replaces it, and an emergency rollback runs it on the migrated schema
again. That worker writes a ledger refund obligation without `refundReason` and
`refundLastRequestedAt`, and an `unknown_order` refund as its outbox row only, with no orphan
obligation.

1. **Expand (these migrations).** New tables and columns only. On `order_payments`,
   `refundReason` and `refundLastRequestedAt` are nullable and no CHECK requires them, so the
   previous worker's writes succeed after the migration and after a rollback. The
   `orphan_refund_obligations` columns can be `NOT NULL`: only the new worker writes that table.
   Each migration backfills what exists when it runs.
2. **New worker.** It writes complete ledger rows and the orphan obligations itself, in the same
   transaction as the request. Every reconciler pass (at start-up, then every 5 minutes) first runs
   an idempotent catch-up (`packages/booking/src/refund-reconciler.ts`): it fills the missing
   fields of any incomplete ledger row by the migration's rules and creates the orphan obligation
   for any `unknown_order` request that has none, from the payment's earliest request. So rows the
   previous worker wrote during the cutover, or during a rollback, become complete obligations on
   the next pass. Until then nothing is lost: the reconciler cannot claim a row without
   `refundLastRequestedAt`, and the request's outbox row still exists.
3. **Contract (deferred to a later migration).** The CHECK that every non-`APPLIED` ledger row
   carries `refundReason`, `refundRequestedAt` and `refundLastRequestedAt` is added only once no
   release older than these migrations can run: after a later release is live, so the rollback
   target already writes complete rows. The same change removes the catch-up, which scans the
   outbox's `payment.refund_requested` rows on every pass. It has no ticket yet.

Tests: `packages/db/src/refund-reconciler-migration.test.ts` (the previous worker's writes after the
migration and after a rollback), `packages/booking/src/refund-cutover.test.ts` (the catch-up) and
`apps/worker/src/refund-recovery-flow.test.ts` (a backfilled orphan obligation whose refund had
completed converges to `REFUNDED`).

## One-time setup runbook

Done once by a maintainer with accounts on each platform. Names below are the defaults in the
repository; Fly app names are global, so if one is taken, change `app` in the `fly.toml` (and,
for NATS, the host in the worker's `NATS_URL`) and the commands below.

1. **Neon.** Create a project (region `aws-eu-central-1`, next to Fly `fra`) and a database
   `ticketarena`. Copy both connection strings: the **pooled** one (host contains `-pooler`) and
   the **direct** one.
2. **Upstash.** Create a Redis database (region `eu-central-1`, TLS on). Copy the REST URL and
   token, and the TLS Redis URL (`rediss://default:<token>@<host>:6379`).
3. **Database schema and catalog.** From a checkout, with the direct URL:
   `DATABASE_URL=<direct> pnpm --filter @ticketarena/db exec prisma migrate deploy`, then
   `DATABASE_URL=<direct> pnpm --filter @ticketarena/worker db:seed` (the demo catalog; seeding is
   not part of the deploy workflow).
4. **NATS on Fly.** `fly apps create ticketarena-nats`, then
   `fly volumes create nats_data --app ticketarena-nats --region fra --size 1`, then
   `fly secrets set --app ticketarena-nats --stage NATS_TOKEN=<openssl rand -hex 32>` (NATS refuses
   to start without it), then from the
   repository root `fly deploy infra/fly/nats --ha=false` (the directory argument is the working
   directory, so its `fly.toml` is found there; a `--config` path would resolve inside it).
   Check: `fly checks list --app ticketarena-nats` shows `jetstream` passing.
5. **Worker on Fly.** `fly apps create ticketarena-worker`, then
   `fly secrets set --app ticketarena-worker --stage DATABASE_URL=<direct> REDIS_URL=<rediss url> NATS_TOKEN=<the same token>`,
   then from the repository root
   `fly deploy . --config infra/fly/worker/fly.toml --dockerfile infra/fly/worker/Dockerfile --ignorefile infra/fly/worker/Dockerfile.dockerignore --ha=false`.
   `--ignorefile` matters: the root `.dockerignore` denies everything. Check: `fly checks list --app ticketarena-worker` shows `health` passing
   and `fly logs --app ticketarena-worker` shows `worker listening`. Make sure exactly one machine
   runs (`fly scale count 1 --app ticketarena-worker`).
6. **Vercel.** Import the GitHub repository as a project with **Root Directory `apps/web`**
   (framework Next.js; `vercel.json` supplies the build command and turns git deployments off).
   In Settings → Environment Variables (Production) add `DATABASE_URL` (pooled),
   `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `REDIS_URL`, `SESSION_SECRET`,
   `ADMISSION_SECRET` and `ADMIN_PASSWORD`; leave `DATABASE_DRIVER` unset. Note the project and
   team ids (`vercel link` writes them to `.vercel/project.json`; do not commit that directory)
   and create a token (Account Settings → Tokens).
   In Settings → Environment Variables also turn on **Enable access to System Environment
   Variables**: it sets `VERCEL=1` at runtime, without which the
   [catalog rate limit](../architecture/index.md#catalog-rate-limit) is silently off.
7. **GitHub.** Repository Settings → Secrets and variables → Actions: add
   `DATABASE_URL_UNPOOLED` (direct), `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` and
   `FLY_API_TOKEN` (`fly tokens create deploy --app ticketarena-worker`).
8. **First deploy.** Actions → Deploy → Run workflow on `main`. All three jobs (`migrate`, `web`,
   `worker`) must run, none skipped. Open the Vercel production URL: `/events` lists the seeded
   events and `/admin/login` accepts `ADMIN_PASSWORD`. Then register an account at
   `/en/register` and sign out and in again: this is the only check that the native argon2 binary
   loads on Vercel (see [Password hashing](#password-hashing)).

From then on every push to `main` that passes CI deploys itself.

## Operating the demo

- **Health.** `fly checks list --app ticketarena-worker` (`/health`, reports Redis, `FAILED` outbox
  rows and the consumer and DLQ figures too) and `--app ticketarena-nats`
  (`/healthz?js-enabled-only=true`). The `/admin` dashboard shows queue, seats, orders, pending
  payments, message health, stuck refunds and the live feed. Its consumer and DLQ figures come from
  the worker's `/health` at `WORKER_HEALTH_URL` (Vercel); the worker is not public, so in this
  topology the variable stays unset and the dashboard reports those figures as unavailable, while
  outbox lag, the feed and the refunds, read from Postgres, still work.
- **Stopping.** Fly sends SIGTERM and kills after `kill_timeout = "30s"`. The worker stops its
  loops and connections within `DEFAULT_SHUTDOWN_DEADLINE_MS` (25 s, `apps/worker/src/lifecycle.ts`),
  then exits 0; a failed stop or the deadline exits 1 and logs the component (`worker did not stop
  within ...`). A start that fails (for example the health port is taken or NATS is unreachable) logs
  `worker failed to start`, stops what it started and closes what it had opened within one shared 25 s budget
  (naming any part that did not stop) and exits 1.
- **Logs.** `fly logs --app ticketarena-worker` (pino JSON, `correlationId` per flow); Vercel →
  Project → Logs for the web app.
- **Rollback.** The default is a revert commit pushed to `main`: it passes CI and deploys like any
  change, with the migrations left in place. Migrations are forward-only: fix forward with a new
  migration. An emergency rollback of the code alone, outside the workflow, is allowed only to the
  release that ran immediately before the last deploy, which the expand/contract rule above keeps
  compatible with the current schema: web `vercel rollback` (or promote that deployment in the
  dashboard); worker `fly releases --app ticketarena-worker --image`, then
  `fly deploy --image <that image>` with the same flags. Follow it with the revert on `main`, or
  the next deploy brings the change back.
- **Secret rotation.** `SESSION_SECRET` logs out every session and admin; `ADMISSION_SECRET`
  revokes every admission token; both take effect on the next Vercel deployment. A Neon or
  Upstash credential change must be applied to Vercel, Fly (`fly secrets set`, which restarts the
  worker) and GitHub together. A new `NATS_TOKEN` goes to both Fly apps: set it on
  `ticketarena-worker` with `--stage`, then on `ticketarena-nats` (restarts NATS), then
  `fly secrets deploy --app ticketarena-worker`; the worker is refused while the two differ.
- **Scaling.** Exactly one worker machine and one NATS machine. Never `fly scale count` above 1:
  the admission ticker and reaper assume a single worker, and JetStream runs as a single node.
- **NATS data.** Fly snapshots the volume daily (`fly volumes snapshots list`). Losing the
  volume loses only undelivered messages and consumer positions; the outbox rows stay in Postgres.
- **Recovery.** Recreating a consumer, replaying a dead-lettered message and recovering from a lost
  NATS volume follow the [consumer recovery runbook](../messaging/consumer-recovery.md)
  ([ADR 0011](../adr/0011-delivery-retry-dlq-recovery.md)): stop the worker's one machine (its id
  from `fly machine list --app ticketarena-worker --json`, then
  `fly machine stop <machine id> --app ticketarena-worker`), run `consumer:recover` or
  `outbox:republish` from a machine that reaches Neon (direct URL) and NATS, then
  `fly machine start <machine id> --app ticketarena-worker`. Stop it rather than scale the app to
  zero: scaling to zero destroys the machine, and scaling back up has none left to clone. After a lost volume,
  start the worker first (it declares the empty stream and its consumers), then re-publish the lost
  window from the outbox. Recovery reaches back 14 days: the worker's retention job deletes
  published outbox rows and `processed_messages` older than that. A `FAILED` outbox row has its own
  [runbook](../messaging/failed-outbox-event.md).
- **Point-in-time restore of Postgres.** Point-in-time restore of the identity database is not
  supported until ticket 94 is closed; do not start one; see
  [ticket 94](../../issues/94-point-in-time-restore-recovery-for-every-consumer.md). The identity
  schema shares the one Postgres database with every other schema, so this covers any
  point-in-time restore of it and any switch to a Neon branch of it.
- **Taking the apps off the database.** A logical restore of Postgres takes both apps off it
  before the dump and brings them back after its runbooks:
  [Taking the apps off the database for a logical restore](#taking-the-apps-off-the-database-for-a-logical-restore).

### Taking the apps off the database for a logical restore

A logical restore (`pg_dump`/`pg_restore` into a new cluster, a provider move) needs both apps off
Postgres from before the dump until its runbooks and their checks have passed; its steps are in the
[database docs](../database/index.md#identity-schema) and
[ADR 0033](../adr/0033-identity-reset-intake-runs-in-the-worker.md). This is the one place for the
commands that take the apps off and bring them back. **Not verified on a real deployment yet.** It
is not a point-in-time restore procedure; that is not supported (above).

There is no maintenance mode and Vercel has no scale-to-zero: a deployment's functions run whenever
a request arrives. Without `DATABASE_URL` every request that needs the database fails at
`parseServerEnv` with an error naming `DATABASE_URL` and opens no connection. A Vercel variable
reaches only deployments made after the change, so the web app is deployed again.

**Take the apps off, before the dump:**

1. Freeze deploys: `gh workflow disable Deploy` (the `name:` of `.github/workflows/deploy.yml`),
   then wait until no Deploy run is in progress (`gh run list --workflow Deploy --limit 5`).
   Otherwise a push to `main` would migrate and deploy in the middle of the restore.
2. Stop the worker, keeping its machine. Record the id of its one machine (the setup runs exactly
   one) from `fly machine list --app ticketarena-worker --json`, then
   `fly machine stop <machine id> --app ticketarena-worker`, and check that
   `fly machine status <machine id> --app ticketarena-worker` shows it `stopped`. Do not scale the
   app to zero: that destroys the machine, and scaling back up has no machine left to clone
   ([Fly docs](https://fly.io/docs/launch/scale-count/#scale-to-zero-and-back-up)). The worker
   serves nothing public (no `[http_service]` in its `fly.toml`), so no request restarts a
   stopped machine.
3. Take the web app off: remove `DATABASE_URL` and deploy the commit the **current production
   deployment** was built from (Vercel → Project → Deployments → Production (Current); not the tip
   of `main`, which may hold a commit that never deployed). Check it out in a **separate
   `git worktree`**, so the recovery checkout that runs the runbooks stays as it is. With
   `VERCEL_TOKEN`, `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` exported (`read -rs VERCEL_TOKEN && export VERCEL_TOKEN`;
   the pinned CLI reads the token itself, so it stays out of the shell history and `ps`), run the
   deploy workflow's own commands (job `web`):

   ```bash
   git worktree add ../ticketarena-production-web <commit>
   cd ../ticketarena-production-web
   pnpm install --frozen-lockfile
   npm install --global vercel@66.6.0
   vercel env rm DATABASE_URL production --yes
   vercel pull --yes --environment=production
   vercel build --prod
   vercel deploy --prebuilt --prod
   cd -
   ```

   Wait until the deploy has finished: a request that reads the database (signing in) must now
   fail, with an error naming `DATABASE_URL` in Vercel → Project → Logs. This shows only that the
   new deployment is off; earlier deployments keep their own `DATABASE_URL` and can still write
   (see the limits below), which step 4 closes.
4. Prove that every app writer has stopped. Mandatory: the dump and the switch depend on it. The
   apps reach the old cluster through the web app's pooled `DATABASE_URL`, the worker's direct
   `DATABASE_URL` and the deploy workflow's `DATABASE_URL_UNPOOLED`. The setup copies all three
   from the one Neon project's connection strings, so they name one role: the user in those URLs. Check that it is
   the same in all three. Read the role of each URL from the Neon console's connection details
   or from the setup record; Fly and GitHub secrets cannot be read back. A Vercel Preview or
   Development scope `DATABASE_URL` that points at this database is a writer too. If they name
   different roles, do 1 to 4 below for each of them, and
   list every one of them in the queries of 3 and 4 (`usename IN ('<role>', …)`). Rotation alone
   does not stop a writer: a connection that authenticated before it keeps working, on Neon and
   through its pooler, so the sessions are ended too.

   Before 1, list every role that has a session, as the operator's role:

   ```sql
   SELECT usename, count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() GROUP BY usename;
   ```

   Every role in the result other than the operator's must be one of the app roles that 1 to 4
   cover, or have a written explanation of why it cannot write to the database; otherwise stop
   here and follow **If you stop** below. Run all of step 4 before opening any other session for
   the dump: 3 also ends the operator's other sessions of the same role.
   1. Reset the role's password (Neon console → Roles → Reset password).
   2. Check that the old one is refused. Enter it without it reaching argv or the shell history;
      `<password-free URL>` is the old cluster's direct URL without its password:

      ```bash
      read -rs OLD_PGPASSWORD
      PGPASSWORD="$OLD_PGPASSWORD" psql "<password-free URL>" -X -c 'SELECT 1'
      unset OLD_PGPASSWORD
      ```

      psql must fail with a password authentication error.
   3. With the **new** password (as in [Passing the database password to
      psql](#passing-the-database-password-to-psql)), end every other session of the role:

      ```sql
      SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '<role>' AND pid <> pg_backend_pid();
      ```

   4. Check that none is left, other than your own session:

      ```sql
      SELECT count(*) FROM pg_stat_activity WHERE usename = '<role>' AND pid <> pg_backend_pid();
      ```

   Take the dump only when, for every role, the old password is refused and this returns 0.
   A session that reappears after 3 authenticated with the new password, so something still holds
   it: find it before going on, with
   `SELECT pid, application_name, client_addr FROM pg_stat_activity WHERE usename = '<role>' AND pid <> pg_backend_pid();`.
   If either check cannot be shown, do not take the dump: stop here and follow **If you stop** below.
   When `pg_dump` finishes, run the count of 4 again: it must still return 0. If it does not, run
   the `pid, application_name, client_addr` query above, treat the dump as invalid and repeat
   step 4 before taking a new one.

**Bring them back**, once the restore's runbooks and their checks have passed:

1. The worker, on the machine recorded in step 2: stage the new cluster's direct URL, apply it,
   then start the machine:

   ```bash
   read -rs WORKER_URL
   printf 'DATABASE_URL=%s\n' "$WORKER_URL" | fly secrets import --stage --app ticketarena-worker; unset WORKER_URL
   fly secrets deploy --app ticketarena-worker
   fly machine start <machine id> --app ticketarena-worker
   ```

   `read -rs` takes the direct URL without echoing it, and `printf` is a shell builtin, so the URL
   with its password reaches neither argv, the shell history nor the scrollback; `fly secrets import`
   reads it from standard input. Every URL with a password typed in this subsection is passed the
   same way.
   `fly secrets deploy` on a stopped machine is expected to update it without starting it (not
   verified); either way the secret is in place before the worker runs. Wait for a healthy start:
   `fly machine status <machine id> --app ticketarena-worker` shows it `started`,
   `fly checks list --app ticketarena-worker` shows `health` passing, and
   `fly logs --app ticketarena-worker` shows `worker listening` and no
   `password authentication failed`.
2. The web app, from the same worktree:

   ```bash
   cd ../ticketarena-production-web
   read -rs WEB_URL
   printf '%s' "$WEB_URL" | vercel env add DATABASE_URL production; unset WEB_URL
   vercel pull --yes --environment=production
   vercel build --prod
   vercel deploy --prebuilt --prod
   cd -
   ```

   `WEB_URL` is the new cluster's **pooled** URL; `vercel env add` reads the value from standard
   input. Check that signing in works again.
3. Deploys, with the new direct URL:

   ```bash
   read -rs DEPLOY_URL
   printf '%s' "$DEPLOY_URL" | gh secret set DATABASE_URL_UNPOOLED; unset DEPLOY_URL
   gh workflow enable Deploy
   ```

   `gh secret set` reads the value from standard input. If `main` moved meanwhile,
   `gh workflow run Deploy --ref main`.

**If you stop** at any step of "Take the apps off" (a failed `vercel build` or deploy included) or
before the switch, bring back whatever that step and the ones before it changed, on the old cluster.
If step 4 reset a role's password, every URL given back below carries the password step 4 set;
the old one is refused now:

- the web app: if `DATABASE_URL` was removed, add it again with the old cluster's pooled URL and
  deploy, as in step 2 of "Bring them back" (if the worktree was never created, create it as in
  step 3 above first). If removing it failed, you stopped at step 3, before step 4 could reset a
  password: the current deployment still has its `DATABASE_URL` and nothing is needed;
- the worker, if it was stopped: as in step 1 of "Bring them back" (the same `read -rs WORKER_URL`
  and `printf` form), on the machine recorded in step 2, with the old cluster's direct URL with the
  password step 4 set. If step 4 reset no password, its `DATABASE_URL` still authenticates: skip
  `fly secrets import` and `fly secrets deploy` and only start the machine. Wait for the same
  healthy start;
- deploys, if they were frozen: if step 4 reset the password, set `DATABASE_URL_UNPOOLED` as in
  step 3 of "Bring them back" (the old cluster's direct URL with the new password); then
  `gh workflow enable Deploy`;
- then the cleanup below.

**Every exit path ends with the cleanup**, whether the restore completed or was abandoned, run from
the recovery checkout:
`rm -rf ../ticketarena-production-web/.vercel && git worktree remove ../ticketarena-production-web`.
`vercel pull` and `vercel build` leave an untracked `.vercel/` directory that holds the pulled
production environment file, with the production secrets, so a plain `git worktree remove` is
refused and the directory must not be left behind. Remove it by name, not with `--force`, which
would also discard any other change left in the worktree; if `git worktree remove` is still
refused, run `git -C ../ticketarena-production-web status` and look at what is left before deciding
on `--force`.

**Limits, stated plainly:**

- Not verified on a real deployment.
- Earlier deployments keep their own `DATABASE_URL` and stay reachable at their deployment URLs
  unless the project's Deployment Protection covers them.
- Skew Protection, if on, can route browsers that loaded an earlier deployment to it.
- A write through such a deployment after the dump would land on the old cluster and be lost;
  step 4 is what proves none can happen, by rotating every app role's password and then ending
  every other session of it before the dump (rotation alone does not, because a connection opened
  before it keeps working;
  [Vercel on rotating secrets](https://vercel.com/docs/environment-variables/rotating-secrets)).
  Not verified on a real deployment.

#### Passing the database password to psql

The runbooks' commands (`psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f …`) and the checks in step 4
above take a **password-free** `DATABASE_URL` (no `:password@` in it). A password inside the URL is
part of psql's argv and shows in `ps` for as long as psql runs. Put it in `PGPASSWORD` instead,
typed so that it reaches neither argv nor the shell history, and unset it when done:

```bash
read -rs PGPASSWORD && export PGPASSWORD
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f packages/db/prisma/runbooks/logical-restore-reset-requests.sql
unset PGPASSWORD
```
