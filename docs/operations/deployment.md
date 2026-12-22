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

**Before step 1, record where each old password can be verified.** Find the role each app's URL
names, as step 4 says, and for each role write down where the password the apps were deployed with
can be checked: the secure record or password manager entry their `DATABASE_URL` secrets were set
from. Do it now, before any secret is removed, any password is reset and the worker is stopped:
step 3 removes the web app's Vercel `DATABASE_URL`, step 4 resets the passwords, Fly and GitHub
secrets cannot be read back, and earlier deployments keep using the old password. Step 4's check
that the old password is refused needs that password. If any role has no source you can verify,
stop here, before anything is taken off: nothing has changed yet.

1. Freeze deploys: `gh workflow disable Deploy` (the `name:` of `.github/workflows/deploy.yml`),
   then prove that every Deploy run has completed. Otherwise a push to `main`, or a run started
   before the freeze, would migrate and deploy in the middle of the restore: disabling the workflow
   does not cancel a run that started before it. The block lists every run of the workflow, disabled
   or not, in one listing with no status filter, so a run cannot slip between two queries by
   changing status, and it passes only when every listed run has the status `completed`. Queries per
   status would race: a run can leave `pending` just after the `in_progress` query has run and then
   match no later filter. `gh api --paginate` fetches every page of the workflow's runs (GitHub
   caps this list at 1,000 runs only when it is filtered, and this one is not), and `--jq` turns
   each page into a `total <total_count>` line and one `run <id> <status>` line per run (both
   checked with gh 2.87.3). The path names the repository explicitly, `balirulez88/TicketArena`
   (this repository's `origin` remote), so the listing reads that repository's runs whatever
   checkout it runs from. The other `gh` commands of this section (`gh workflow disable`,
   `gh run cancel`, `gh secret set`, `gh workflow enable`) act on the repository of the checkout
   they run in: run them from the recovery checkout, and check first that
   `gh repo view --json nameWithOwner --jq .nameWithOwner` prints `balirulez88/TicketArena`. The
   block stops when the query fails, when a line is not one of these two forms, when the pages
   disagree on the total, when a run id is listed twice (a run that starts while the pages are
   fetched shifts them), or when the runs listed are not exactly that total, an empty answer
   included:

   ```bash
   (
     listing=$(gh api --paginate "repos/balirulez88/TicketArena/actions/workflows/deploy.yml/runs?per_page=100" --jq '"total \(.total_count)", (.workflow_runs[] | "run \(.id) \(.status)")') ||
       { echo "Deploy run query failed: stop and follow If you stop" >&2; exit 1; }
     total='' listed=0 unfinished=0 bad=0 seen=' '
     while read -r kind first second rest; do
       case "$kind" in
         total)
           case "$first" in ''|*[!0-9]*) bad=1 ;; esac
           [ -z "$rest$second" ] && { [ -z "$total" ] || [ "$total" = "$first" ]; } || bad=1
           total=$first ;;
         run)
           case "$first" in ''|*[!0-9]*) bad=1 ;; esac
           case "$seen" in *" $first "*) bad=1 ;; esac
           seen="$seen$first "
           [ -n "$second" ] && [ -z "$rest" ] || bad=1
           listed=$((listed + 1))
           if [ "$second" != completed ]; then
             unfinished=$((unfinished + 1))
             echo "Deploy run $first is $second" >&2
           fi ;;
         *) bad=1 ;;
       esac
     done <<< "$listing"
     if [ "$bad" -ne 0 ] || [ -z "$total" ] || [ "$listed" -eq 0 ] || [ "$listed" -ne "$total" ]; then
       echo "Deploy run query gave no complete listing: stop and follow If you stop" >&2; exit 1
     fi
     if [ "$unfinished" -ne 0 ]; then
       echo "$unfinished Deploy run(s) not completed: wait until they finish, then run this block again" >&2; exit 1
     fi
     echo "no unfinished Deploy run"
   )
   ```

   Go on only when it prints `no unfinished Deploy run` and exits 0. A run that waits for an
   approval or a concurrency slot (`waiting`, `requested`, `pending`) does not finish by itself:
   cancel it with `gh run cancel <run id>`, with the id the block printed, then run the block again.
   A run whose conclusion is `action_required` has the status `completed`, so it passes.
   The proof assumes the workflow was disabled first: the listing shows only that no run was
   unfinished when it was taken, and only the disable keeps a new run from starting after it.
   Whether a run of a disabled workflow can still be re-run (`gh run rerun` or Re-run in the web
   UI) is not verified from GitHub's docs, so re-run no Deploy run during the restore, and the block
   is run again after the dump and before the bring-back rather than trusted once.
2. Stop the worker, keeping its machine. Record the id of its one machine (the setup runs exactly
   one) from `fly machine list --app ticketarena-worker --json`, then
   `fly machine stop <machine id> --app ticketarena-worker`, and check that
   `fly machine status <machine id> --app ticketarena-worker` shows it `stopped`. Then record the
   worker's latest release version from `fly releases --app ticketarena-worker` (the newest row);
   **If you stop** compares against it. Do not scale the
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
   different roles, do 1 and 3 to 6 below for each of them, 2 once, after all the resets, and list
   every one of them in the queries of 5 and 6 (`usename IN ('<role>', …)`). Rotation alone does not
   stop a writer: a connection that authenticated before it keeps working, on Neon and through its
   pooler, so the compute is restarted and the sessions are ended too.

   Choose the **old cluster's record** first, in the Neon console: the endpoint host of the
   production project (the direct host, not its `-pooler` form) and the name of the database the
   apps use, as the console shows them (not verified), never a host or a name read from a URL you
   type. Every query of this step, 3's check that the old password is refused, and the dump run
   through the record-bound block on it
   ([Running psql on the recorded target](#running-psql-on-the-recorded-target)): `STEP='session'`
   for the queries, `STEP='old-password'` for 3's check and `STEP='dump'` for the dump. Nothing in
   this step runs psql on a typed URL.

   Before 1, list every role that has a session, as the operator's role:

   ```sql
   SELECT usename, count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() GROUP BY usename;
   ```

   Every role in the result other than the operator's must be one of the app roles that 1 to 6
   cover, or have a written explanation of why it cannot write to the database; otherwise stop
   here and follow **If you stop** below. Run all of step 4 before opening any other session for
   the dump: 2 ends every session of the compute, and 5 also ends the operator's other sessions of
   the same role.
   1. Reset the role's password (Neon console → Roles → Reset password).
   2. Once every role's password is reset, restart the old cluster's compute (Neon console → the
      branch → Computes → Restart; the Neon API's
      `POST /projects/{project_id}/endpoints/{endpoint_id}/restart` is meant to do the same; neither
      the labels nor the API call are verified), and wait until the compute is active again. Neon
      documents the restart for a reset password
      ([Neon on resetting a password](https://neon.com/docs/manage/roles#reset-a-password)): a client
      that authenticated before the reset stays connected until the compute restarts. Through the
      pooler in transaction mode
      ([Neon on connection pooling](https://neon.com/docs/connect/connection-pooling#connection-pooling-in-transaction-mode))
      an idle client holds no Postgres backend at all and gets one back for its next transaction,
      so no count of backends can show it gone; the restart drops direct and pooled clients alike.
   3. Check that the old password is refused on both endpoints, the direct host and the `-pooler`
      host, with the record-bound block and `STEP='old-password'`, on the old cluster's record and
      the role. Copy the old password from the source recorded before step 1, the secure record or
      password manager entry the apps' `DATABASE_URL` secrets were set from (the part between `:`
      and `@` of the URL, percent-decoded); never type it from memory, and never read it from
      Vercel's project variables: step 3 removed the Production one. The check proves only that
      the string you type is refused, not that it is the password every writer holds. Type the old
      password first, then the new one: neither reaches argv, the shell history or the output.
      The block derives the pooled host from `RECORD_HOST` as `<first label>-pooler.<rest>` and
      first connects with the **new** password on both endpoints: each must reach the recorded
      database, since a refusal on an endpoint the role cannot reach proves nothing. Then it tries
      the old password on each, and it passes only when the old password is refused on both with
      a refusal for the role, Postgres's `password authentication failed for user "<role>"` or
      Neon's proxy's
      `password authentication failed for user '<role>'`, in English, printing
      `the old password is refused on the direct and the pooled endpoint`. It stops when the old
      password connects, and on any other failure (a host name that does not resolve, a TLS error,
      any other server error, the refusal in another language): such a failure says nothing about
      the password. Any other text stops the check, a localized message included; neither form is
      verified against a live Neon endpoint.
   4. With the **new** password, after the restart, list every role that has a session again
      (in the record-bound block with `STEP='session'`, the password typed into it), with the query
      above: the same rule applies to its result.
   5. End every other session of the role:

      ```sql
      SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '<role>' AND pid <> pg_backend_pid();
      ```

   6. Check that none is left, other than your own session:

      ```sql
      SELECT count(*) FROM pg_stat_activity WHERE usename = '<role>' AND pid <> pg_backend_pid();
      ```

   Take the dump only when, for every role, the compute has restarted after its password reset,
   the old password is refused on the direct and on the pooled endpoint, and the count of 6
   returns 0. A session that reappears after 5 authenticated with the new password, so something
   still holds it: find it before going on, with
   `SELECT pid, application_name, client_addr FROM pg_stat_activity WHERE usename = '<role>' AND pid <> pg_backend_pid();`.
   If any of these checks cannot be shown, do not take the dump: stop here and follow **If you
   stop** below. Take the dump with that block, `STEP='dump'` and `DUMP_DIR` set to an
   existing directory outside the checkout: it runs `pg_dump` on the connection built from the old
   cluster's record, and only once `SELECT current_database()` returns the recorded database, into
   a new private directory it creates under `DUMP_DIR`, and prints the dump's path, which
   `STEP='restore'` takes as `DUMP_FILE`. **If you stop** checks
   the URLs it gives back against this record. When `pg_dump` finishes, run the count of 6 again: it must still return 0. If it
   does not, run the `pid, application_name, client_addr` query above, treat the dump as invalid
   and repeat step 4 before taking a new one. Then run the deploy-freeze block of step 1 again: it
   must print `no unfinished Deploy run`. If it does not, a Deploy run may have migrated the old
   cluster during the dump: treat the dump as invalid, find how the run started, and take a new
   dump only once the block passes again.

**Bring them back**, once the restore's runbooks and their checks have passed. Each URL goes back
through a secret update, and each update must succeed before its own restart, web deploy or
workflow re-enable runs: every block below runs the next step only when the update exited 0, and
forgets the URL either way. Paste each block whole: its parentheses make the shell read all of it
before `read -rs` waits for the URL, so no later line is taken as the URL, and run it in a subshell,
so neither the URL nor `set -o pipefail` stays in your shell. `set -o pipefail` makes the pipeline
fail when `printf` fails too, not only the update. A block that reads an empty URL stops before any
CLI runs, and a block whose update, restart, deploy or re-enable fails prints which step failed and
where to go. Any non-zero exit from a block means stop: do not go on to the next block, and do what
the block printed. On the first run of step 1, before any `fly secrets deploy` in it has run with
the new cluster's URL, that can be **If you stop**; from then on it never is.

**The worker's first `fly secrets deploy` with the new cluster's URL is the point of no return.**
It is the first command that can start the worker on the new cluster: `fly secrets deploy` on a
stopped machine is expected to update it without starting it, but that is not verified, so it
counts as a start. Until it runs in step 1, no app has written to the new cluster: if the secret
update before it fails on the first run of step 1, stop: do not start the worker, deploy the web app
or re-enable Deploy, and follow **If you stop** below. Once it has run, even if it reported a
failure, the worker may already have committed to the new cluster and acknowledged messages in the
shared JetStream stream, and from step 2 on the web app may take writes there too: going back to the
old cluster would lose those results while the broker counts them as acknowledged. From then on, any
failed step is fixed and re-run on the new cluster: find the cause, fix it and run that step again
with the new cluster's URL; never follow **If you stop** and never give an app the old cluster's
URL. Step 1's messages say which applies:
`stop and follow If you stop` before the point of no return, `fix and re-run this step on the new database` after it.
Step 1's block cannot tell by itself which run it is, so it reads `PAST_NO_RETURN`, which you set in
it: `no` only on its first run, while no `fly secrets deploy` of step 1 has run with the new
cluster's URL, `yes` on every run after that, and `back` only when **If you stop** runs it with the
old cluster's URL. With `yes`, every failure it prints is
`fix and re-run this step on the new database`; with `back`, every failure it prints is
`fix and re-run this block with the old cluster's URL`; any other value stops it before it reads the
URL. When unsure whether a `fly secrets deploy` of step 1 has run with the new cluster's URL, set
`PAST_NO_RETURN='yes'`: it is the safe value, since it never sends you back. Steps 2 and 3 can be run toward
either cluster, so a failure there prints only `fix and re-run this step`: in this section that means
on the new database, with the new cluster's URL; from **If you stop**, with the old cluster's URL.

Each block below also reads the target record, which you set at its top as `RECORD_HOST` and
`RECORD_DB`, as you set `PAST_NO_RETURN`: a placeholder left in or an empty value stops it before it
reads the URL. After `read -rs` the block takes the URL's host and database with shell builtins, so
the URL reaches no argv and is never printed, compares them with the record, and on any difference
prints which one differs and stops before any secret update. Before it splits the URL, the block
stops unless the URL starts exactly with `postgresql://` or `postgres://`, in lower case, and on a
`\`, a tab or any other control character anywhere in it: libpq, `pg` and the block's own split
could each read such a URL in their own way. For a URL starting `postgresql://` or `postgres://`,
the block reads it as `pg` (and the apps' drivers) does: the authority runs from after `scheme://`
to the first `/`, the host is what follows the authority's last `@`, up to the port, and the
database is everything after that first `/`, up to `?`. libpq ends the userinfo at the first `@`
instead, so a raw `@` in a password must be written as `%40` for psql. Either way the result fails
safe: libpq then reads a host holding an `@`, which reaches no server, let alone another one. A database holding a `/` or an `@` stops the block. libpq needs a `/` in the password
percent-encoded (`%2F`): a raw one ends the authority early, so the block reads another host or port
and stops, as libpq would not reach the recorded host either. It also stops there on a URL whose query holds any parameter but `sslmode`,
`channel_binding`, `application_name` and `connect_timeout`, or one of them twice, on a URL naming
several hosts or a port other than 5432, and on a URL holding a `#`: libpq lets a query parameter
such as `host`, `hostaddr`, `port`, `dbname`, `user`, `service` or `options` override what the
authority and the path name, so a URL whose host and database match the record could still reach
another server. The list is the parameters the Neon console puts in its URLs (`sslmode`,
`channel_binding`) and the worker's `application_name`, plus `connect_timeout`; a name in another
case or percent-encoded is another parameter and stops the block too. Of those parameters it accepts
`sslmode` only as `require`, `verify-ca` or `verify-full`, `channel_binding` only as `require` or
`prefer`, `application_name` only of letters, digits, `.`, `_` and `-`, and `connect_timeout` only
of digits, and it stops on a second `?`: `sslmode=disable`, `allow` or `prefer` would let the app
connect without TLS. A record value holding `?`, `/`, `@`, `#`, `,`, `:`, `&`, `%` or whitespace
stops the block too, before it reads the URL: inside a URL such a value would end the host or the
database early, or name a port or a second host.
Toward the new cluster the record is the target record chosen in the Neon console before the dump
was loaded; from **If you stop**, the old cluster's record.

Before the first run of step 1, run the deploy-freeze block of step 1 of "Take the apps off" once
more: go on only when it prints `no unfinished Deploy run`. Otherwise stop before any app is given a
URL, and do what the block printed.

1. The worker, on the machine recorded in step 2: stage the new cluster's direct URL, apply it,
   then start the machine. Each run of the block below gives the worker its own `application_name`,
   so the check after the start can tell the worker's sessions from any other: pick
   `ticketarena-worker-<UTC timestamp>` (the timestamp from `date -u +%Y%m%dT%H%M%SZ`), write it
   down, and append it to the URL you type as `application_name=ticketarena-worker-<UTC timestamp>`
   (after `&`, or after `?` when the URL has no query yet). A new name on every run of the block,
   re-runs included: a session carrying an earlier run's name says nothing about this start. The
   worker's `pg` driver sends the URL's `application_name` to Postgres as the session's own
   (`packages/db/src/logical-restore-runbook.test.ts` shows it through the worker's own client on a
   local Postgres). The operator's own sessions, for this count and for the session query after
   the start, run on the **check URL**, built from the target record chosen in the Neon console
   before the dump was loaded ([database docs](../database/index.md#identity-schema), step 2 of the logical
   restore), never from the URL the worker is given:
   `postgresql://<role>@<recorded host>/<recorded database>?sslmode=verify-full&sslrootcert=system`, password-free, with
   the password in `PGPASSWORD` ([Passing the database password to psql](#passing-the-database-password-to-psql)),
   opened with the record-bound psql block and `STEP='session'` ([Running psql on the recorded target](#running-psql-on-the-recorded-target)),
   which builds that URL, drops every inherited `PG*` variable and opens the session only once
   `current_database()` returns the recorded database. It carries no `application_name`, so psql labels its sessions `psql`, never the run's name.
   First, on the first run only, on the check URL, as the operator, close your other sessions of
   the worker's role and check that this returns 0:

   ```sql
   SELECT count(*) FROM pg_stat_activity WHERE usename = '<role>' AND datname = current_database() AND pid <> pg_backend_pid();
   ```

   The block compares the host and the database (the path after the host) of the URL you type with
   the target record and stops before any secret update on any difference: a worker URL that
   authenticates on the wrong database would otherwise pass every check below that it alone
   defines. Then, with `<no, yes or back>` replaced as above and `<recorded host>` and
   `<recorded database>` with the record:

   ```bash
   (
     set +x
     set -o pipefail
     PAST_NO_RETURN='<no, yes or back>'
     RECORD_HOST='<recorded host>'
     RECORD_DB='<recorded database>'
     case "$PAST_NO_RETURN" in
       no) on_update_failure='stop and follow If you stop'
         on_failure='fix and re-run this step on the new database' ;;
       yes) on_update_failure='fix and re-run this step on the new database'
         on_failure="$on_update_failure" ;;
       back) on_update_failure="fix and re-run this block with the old cluster's URL"
         on_failure="$on_update_failure" ;;
       *) echo "PAST_NO_RETURN is neither no, yes nor back: stop" >&2; exit 1 ;;
     esac
     for recorded in "$RECORD_HOST" "$RECORD_DB"; do
       case "$recorded" in
         ''|*'<'*|*'>'*) echo "RECORD_HOST or RECORD_DB is empty or a placeholder: stop" >&2; exit 1 ;;
         *['?/@#,:&%']*|*[[:space:]]*)
           echo "RECORD_HOST or RECORD_DB holds a character a URL reads differently: stop" >&2; exit 1 ;;
       esac
     done
     read -rs WORKER_URL && [ -n "$WORKER_URL" ] || { echo "no URL read: stop" >&2; exit 1; }
     refuse() { unset WORKER_URL; echo "$1: stop, nothing was changed" >&2; exit 1; }
     case "$WORKER_URL" in *\\*|*[[:cntrl:]]*) refuse "the URL holds a backslash or a control character" ;; esac
     case "$WORKER_URL" in
       postgresql://*|postgres://*) ;;
       *) refuse "the URL does not start with postgresql:// or postgres://" ;;
     esac
     case "$WORKER_URL" in *'#'*) refuse "the URL holds a #" ;; esac
     base=${WORKER_URL%%\?*}
     query=${WORKER_URL#"$base"}
     query=${query#\?}
     case "$query" in *'?'*) refuse "the URL holds a second ?" ;; esac
     rest=${base#*://}
     authority=${rest%%/*}
     hostport=${authority##*@}
     case "$hostport" in *,*) refuse "the URL names more than one host" ;; esac
     host=${hostport%%:*}
     case "$hostport" in *:*) [ "${hostport#*:}" = 5432 ] || refuse "the URL's port is not 5432" ;; esac
     db=''
     case "$rest" in */*) db=${rest#*/} ;; esac
     [ "$host" = "$RECORD_HOST" ] || refuse "the URL's host is not RECORD_HOST"
     case "$db" in *[/@]*) refuse "the URL's database holds a / or @" ;; esac
     [ "$db" = "$RECORD_DB" ] || refuse "the URL's database is not RECORD_DB"
     bad_value="the URL's query gives sslmode, channel_binding, application_name or connect_timeout a value not allowed"
     seen=' '
     while [ -n "$query" ]; do
       param=${query%%&*}
       case "$query" in *'&'*) query=${query#*&} ;; *) query='' ;; esac
       case "$param" in
         sslmode=require|sslmode=verify-ca|sslmode=verify-full|channel_binding=require|channel_binding=prefer) ;;
         application_name=*) case "${param#*=}" in ''|*[!A-Za-z0-9._-]*) refuse "$bad_value" ;; esac ;;
         connect_timeout=*) case "${param#*=}" in ''|*[!0-9]*) refuse "$bad_value" ;; esac ;;
         sslmode=*|channel_binding=*) refuse "$bad_value" ;;
         *) refuse "the URL's query holds a parameter other than sslmode, channel_binding, application_name and connect_timeout" ;;
       esac
       case "$seen" in *" ${param%%=*} "*) refuse "the URL's query repeats a parameter" ;; esac
       seen="$seen${param%%=*} "
     done
     printf 'DATABASE_URL=%s\n' "$WORKER_URL" | fly secrets import --stage --app ticketarena-worker
     rc=$?
     unset WORKER_URL
     if [ "$rc" -ne 0 ]; then
       echo "secret update failed (exit $rc): $on_update_failure" >&2
       false
     else
       fly secrets deploy --app ticketarena-worker ||
         { echo "worker secret deploy failed: $on_failure" >&2; exit 1; }
       fly machine start <machine id> --app ticketarena-worker ||
         { echo "worker start failed: $on_failure" >&2; false; }
     fi
   )
   ```

   `read -rs` takes the direct URL without echoing it, and `printf` is a shell builtin, so the URL
   with its password reaches neither argv, the shell history nor the scrollback; `fly secrets import`
   reads it from standard input. Every URL with a password typed in this subsection is passed the
   same way.
   If `fly secrets deploy` or `fly machine start` failed, you are past the point of no return:
   check `fly machine status <machine id> --app ticketarena-worker`; if it shows `started`, go on to
   the checks below, otherwise fix the cause and run the block again with the same cluster URL, a
   new `application_name` and `PAST_NO_RETURN='yes'` (skip the session count before the start on
   that re-run: the worker may have connected already). On a re-run whose `fly secrets deploy`
   failed while the machine shows `started`, the worker carries the name of the last run whose
   `fly secrets deploy` succeeded, not this run's: run the session query below with that name, or
   run the block again with a new name and `PAST_NO_RETURN='yes'`. Wait for a healthy start:
   `fly machine status <machine id> --app ticketarena-worker` shows it `started` and
   `fly checks list --app ticketarena-worker` shows `health` passing. That check only shows that
   the process serves `/health`, whose `status` is always `ok`. The worker's start does not wait
   for the database: its loops connect when they first use it, and the outbox relays start before
   the consumers subscribe, so they may query Postgres, and fail, before `worker listening` is
   logged. So check separately that it reaches the database it was given:
   - `fly logs --app ticketarena-worker`, read from the machine's start, not from
     `worker listening`, and for at least 2 minutes after the start, shows `worker listening` and
     neither `outbox relay tick failed` (each outbox relay queries Postgres every 250 ms; the
     worker logs a cause's first failure at once, then at most once every 60 s) nor
     `password authentication failed`;
   - `/health`'s `outbox` field is an object (`alert`, `services`), not `"unavailable"`: it is the
     result of the worker's own query of the outbox tables. `/health` is private, so read it on the
     machine (not verified):
     `fly ssh console --app ticketarena-worker --command "node -e \"fetch('http://127.0.0.1:8080/health').then((r) => r.text()).then(console.log)\""`;
   - on the check URL, as the operator, with `<worker application_name>` the name of this run and
     `<recorded database>` the database name of the target record, this query returns at least one
     row:

     ```sql
     SELECT pid, application_name, client_addr FROM pg_stat_activity WHERE usename = '<role>' AND datname = current_database() AND current_database() = '<recorded database>' AND application_name = '<worker application_name>' AND pid <> pg_backend_pid();
     ```

     Only the worker's URL carries this run's name, and its URL is the direct one, so each of its
     connections is a backend here. As long as your own sessions are opened with a URL without the
     name (as above), a leftover session (your own psql, a session of an earlier run) carries
     another name or none, and a worker connected to another database does not show here, so a row
     is the worker this run started, on this database. This holds on a re-run too,
     and whether or not the count before the start was 0. No row means the check fails, even when
     the log and `/health` checks pass. The query also returns no row when the check URL reaches
     another database than the recorded one, even one where the worker's session carries this
     run's name: `current_database()` must equal the recorded name, which is the target record's,
     chosen in the Neon console, not taken from the worker's URL. The host is checked by building the check URL from the
     record and by the block's own comparison of the worker's URL with it; `inet_server_addr()` is not
     compared: behind Neon's proxy it is expected to return the compute's internal address, which
     the record does not hold (not verified).

   If any of these fails, the worker does not reach the database: stop it again
   (`fly machine stop <machine id> --app ticketarena-worker`), do not bring back the web app, find
   why, fix it on the new cluster (for a wrong URL, run the block again with the right one, a new
   `application_name` and `PAST_NO_RETURN='yes'`) and start the worker again. This is past the
   point of no return: do not go back to the old cluster.
2. The web app, from the same worktree, with the record set in the block as in step 1. The block
   accepts as `WEB_URL`'s host the recorded host or its `-pooler` form, `<first label>-pooler.<rest>`.

   ```bash
   (
     set +x
     set -o pipefail
     RECORD_HOST='<recorded host>'
     RECORD_DB='<recorded database>'
     for recorded in "$RECORD_HOST" "$RECORD_DB"; do
       case "$recorded" in
         ''|*'<'*|*'>'*) echo "RECORD_HOST or RECORD_DB is empty or a placeholder: stop" >&2; exit 1 ;;
         *['?/@#,:&%']*|*[[:space:]]*)
           echo "RECORD_HOST or RECORD_DB holds a character a URL reads differently: stop" >&2; exit 1 ;;
       esac
     done
     cd ../ticketarena-production-web || exit 1
     read -rs WEB_URL && [ -n "$WEB_URL" ] || { echo "no URL read: stop" >&2; exit 1; }
     refuse() { unset WEB_URL; echo "$1: stop, nothing was changed" >&2; exit 1; }
     case "$WEB_URL" in *\\*|*[[:cntrl:]]*) refuse "the URL holds a backslash or a control character" ;; esac
     case "$WEB_URL" in
       postgresql://*|postgres://*) ;;
       *) refuse "the URL does not start with postgresql:// or postgres://" ;;
     esac
     case "$WEB_URL" in *'#'*) refuse "the URL holds a #" ;; esac
     base=${WEB_URL%%\?*}
     query=${WEB_URL#"$base"}
     query=${query#\?}
     case "$query" in *'?'*) refuse "the URL holds a second ?" ;; esac
     rest=${base#*://}
     authority=${rest%%/*}
     hostport=${authority##*@}
     case "$hostport" in *,*) refuse "the URL names more than one host" ;; esac
     host=${hostport%%:*}
     case "$hostport" in *:*) [ "${hostport#*:}" = 5432 ] || refuse "the URL's port is not 5432" ;; esac
     db=''
     case "$rest" in */*) db=${rest#*/} ;; esac
     pooler_host="${RECORD_HOST%%.*}-pooler.${RECORD_HOST#*.}"
     [ "$host" = "$RECORD_HOST" ] || [ "$host" = "$pooler_host" ] ||
       refuse "the URL's host is neither RECORD_HOST nor its -pooler form"
     case "$db" in *[/@]*) refuse "the URL's database holds a / or @" ;; esac
     [ "$db" = "$RECORD_DB" ] || refuse "the URL's database is not RECORD_DB"
     bad_value="the URL's query gives sslmode, channel_binding, application_name or connect_timeout a value not allowed"
     seen=' '
     while [ -n "$query" ]; do
       param=${query%%&*}
       case "$query" in *'&'*) query=${query#*&} ;; *) query='' ;; esac
       case "$param" in
         sslmode=require|sslmode=verify-ca|sslmode=verify-full|channel_binding=require|channel_binding=prefer) ;;
         application_name=*) case "${param#*=}" in ''|*[!A-Za-z0-9._-]*) refuse "$bad_value" ;; esac ;;
         connect_timeout=*) case "${param#*=}" in ''|*[!0-9]*) refuse "$bad_value" ;; esac ;;
         sslmode=*|channel_binding=*) refuse "$bad_value" ;;
         *) refuse "the URL's query holds a parameter other than sslmode, channel_binding, application_name and connect_timeout" ;;
       esac
       case "$seen" in *" ${param%%=*} "*) refuse "the URL's query repeats a parameter" ;; esac
       seen="$seen${param%%=*} "
     done
     printf '%s' "$WEB_URL" | vercel env add DATABASE_URL production --force
     rc=$?
     unset WEB_URL
     if [ "$rc" -ne 0 ]; then
       echo "secret update failed (exit $rc): fix and re-run this step" >&2
       false
     else
       vercel pull --yes --environment=production && vercel build --prod && vercel deploy --prebuilt --prod ||
         { echo "web deploy failed: fix and re-run this step" >&2; false; }
     fi
   )
   ```

   `WEB_URL` is the new cluster's **pooled** URL; `vercel env add` reads the value from standard
   input. `--force` overwrites the variable when it already exists
   ([Vercel CLI docs](https://vercel.com/docs/cli/env#force); `vercel env add --help` of the pinned
   66.6.0 lists it; not verified on a real project), so after a failed pull, build or deploy the
   whole block can be run again: the update then overwrites the variable an earlier run added.
   Running only
   `vercel pull --yes --environment=production && vercel build --prod && vercel deploy --prebuilt --prod`
   from the worktree does the same once the update has succeeded. Before running the block in a
   worktree created afresh (after the cleanup below, for example), confirm that the CLI targets the
   production project: `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` are exported with the production
   project's ids, as in step 3, and `vercel project ls` lists that project; once a `vercel pull` has
   run there, `../ticketarena-production-web/.vercel/project.json` should name the same `projectId`
   (not verified on a real project). Check that signing in works again.
3. Deploys, with the new direct URL, and the record set in the block as in step 1: its host and
   its database must be the recorded ones.

   ```bash
   (
     set +x
     set -o pipefail
     RECORD_HOST='<recorded host>'
     RECORD_DB='<recorded database>'
     for recorded in "$RECORD_HOST" "$RECORD_DB"; do
       case "$recorded" in
         ''|*'<'*|*'>'*) echo "RECORD_HOST or RECORD_DB is empty or a placeholder: stop" >&2; exit 1 ;;
         *['?/@#,:&%']*|*[[:space:]]*)
           echo "RECORD_HOST or RECORD_DB holds a character a URL reads differently: stop" >&2; exit 1 ;;
       esac
     done
     read -rs DEPLOY_URL && [ -n "$DEPLOY_URL" ] || { echo "no URL read: stop" >&2; exit 1; }
     refuse() { unset DEPLOY_URL; echo "$1: stop, nothing was changed" >&2; exit 1; }
     case "$DEPLOY_URL" in *\\*|*[[:cntrl:]]*) refuse "the URL holds a backslash or a control character" ;; esac
     case "$DEPLOY_URL" in
       postgresql://*|postgres://*) ;;
       *) refuse "the URL does not start with postgresql:// or postgres://" ;;
     esac
     case "$DEPLOY_URL" in *'#'*) refuse "the URL holds a #" ;; esac
     base=${DEPLOY_URL%%\?*}
     query=${DEPLOY_URL#"$base"}
     query=${query#\?}
     case "$query" in *'?'*) refuse "the URL holds a second ?" ;; esac
     rest=${base#*://}
     authority=${rest%%/*}
     hostport=${authority##*@}
     case "$hostport" in *,*) refuse "the URL names more than one host" ;; esac
     host=${hostport%%:*}
     case "$hostport" in *:*) [ "${hostport#*:}" = 5432 ] || refuse "the URL's port is not 5432" ;; esac
     db=''
     case "$rest" in */*) db=${rest#*/} ;; esac
     [ "$host" = "$RECORD_HOST" ] || refuse "the URL's host is not RECORD_HOST"
     case "$db" in *[/@]*) refuse "the URL's database holds a / or @" ;; esac
     [ "$db" = "$RECORD_DB" ] || refuse "the URL's database is not RECORD_DB"
     bad_value="the URL's query gives sslmode, channel_binding, application_name or connect_timeout a value not allowed"
     seen=' '
     while [ -n "$query" ]; do
       param=${query%%&*}
       case "$query" in *'&'*) query=${query#*&} ;; *) query='' ;; esac
       case "$param" in
         sslmode=require|sslmode=verify-ca|sslmode=verify-full|channel_binding=require|channel_binding=prefer) ;;
         application_name=*) case "${param#*=}" in ''|*[!A-Za-z0-9._-]*) refuse "$bad_value" ;; esac ;;
         connect_timeout=*) case "${param#*=}" in ''|*[!0-9]*) refuse "$bad_value" ;; esac ;;
         sslmode=*|channel_binding=*) refuse "$bad_value" ;;
         *) refuse "the URL's query holds a parameter other than sslmode, channel_binding, application_name and connect_timeout" ;;
       esac
       case "$seen" in *" ${param%%=*} "*) refuse "the URL's query repeats a parameter" ;; esac
       seen="$seen${param%%=*} "
     done
     printf '%s' "$DEPLOY_URL" | gh secret set DATABASE_URL_UNPOOLED
     rc=$?
     unset DEPLOY_URL
     if [ "$rc" -ne 0 ]; then
       echo "secret update failed (exit $rc): fix and re-run this step" >&2
       false
     else
       gh workflow enable Deploy || { echo "Deploy re-enable failed: fix and re-run this step" >&2; false; }
     fi
   )
   ```

   `gh secret set` reads the value from standard input and overwrites an existing secret, so the
   block can be run again whole. If `main` moved meanwhile, `gh workflow run Deploy --ref main`.

**If you stop** applies only before the point of no return: at any step of "Take the apps off" (a
failed `vercel build` or deploy included), before the switch, or in step 1 of "Bring them back" when
its secret update fails on the first run of step 1, before any `fly secrets deploy` in it has run
with the new cluster's URL. Bring back whatever that step and the ones before it changed, on the
old cluster. Once a `fly secrets deploy` of step 1 has run with the new cluster's URL, even one that
failed, this section no longer applies: fix and re-run the failed step on the new cluster.
Before following this section from step 1 of "Bring them back", do not rely on memory: check that
`fly releases --app ticketarena-worker` shows no release newer than the version recorded when the
worker was stopped. A `fly secrets deploy` is expected to add a release and `--stage` alone not to
(not verified). If the check shows a newer release, or cannot confirm there is none, treat it as past
the point of no return: do not follow this section, and re-run step 1 on the new cluster with
`PAST_NO_RETURN='yes'`, the safe value whenever you are unsure.
If step 4 reset a role's password, every URL given back below carries the password step 4 set;
the old one is refused now. A secret update that fails here too is not retried blindly: find why
before going on. The blocks run here are those of "Bring them back" with the old cluster's URLs.
Step 1's point-of-no-return wording (its `PAST_NO_RETURN`, its database check's "do not go back to
the old cluster") is about the new cluster and does not apply when step 1 is run from here: set
`PAST_NO_RETURN='back'`, and every failure it prints is
`fix and re-run this block with the old cluster's URL`. Steps 2 and 3 print only
`fix and re-run this step`: here that means with the old cluster's URL; none of them sends you to
the new cluster.
On this path the target record is the **old cluster's record**, chosen in the Neon console at the
start of step 4 of "Take the apps off" and the one the dump was taken on, never one built from a URL
you type here. If you stop before step 4, choose it the same way now, before running any block. Each block below takes it as `RECORD_HOST` and `RECORD_DB`,
and the check URL of step 1 is built from it.

- the worker, if it was stopped: as in step 1 of "Bring them back" (the same `read -rs WORKER_URL`
  and `printf` form), on the machine recorded in step 2, with the old cluster's direct URL with the
  password step 4 set. If step 4 reset no password, its `DATABASE_URL` still authenticates: do not
  run that block, run only `fly machine start <machine id> --app ticketarena-worker`. Wait for the
  same healthy start and the same log, `/health` and session checks; when the block runs, it gives
  the worker a new `application_name` as in step 1, and the session query looks for that name.
  If the worker's `DATABASE_URL` is left as it was (only `fly machine start`), it carries no name of
  this run: rely on the log and `/health` checks there. The session count before the start applies
  only when the web app is really off: if you stopped at step 2, or at step 3 before its deploy
  finished (because `vercel env rm`, `vercel build` or the deploy failed), the current production
  deployment still has its `DATABASE_URL`, its sessions of the same role are expected and that
  count proves nothing, so skip it there. Otherwise bring the worker back before the web app, so
  that the web app's sessions of the same role cannot spoil the session count before the start;
- the web app: if `DATABASE_URL` was removed, add it again with the old cluster's pooled URL and
  deploy, as in step 2 of "Bring them back" (if the worktree was never created, create it as in
  step 3 above first). If removing it failed, you stopped at step 3, before step 4 could reset a
  password: the current deployment still has its `DATABASE_URL` and nothing is needed;
- deploys, if they were frozen: if step 4 reset the password, set `DATABASE_URL_UNPOOLED` as in
  step 3 of "Bring them back" (the old cluster's direct URL with the new password), which
  re-enables Deploy once the secret is set; otherwise `gh workflow enable Deploy`;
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
  step 4 is what proves none can happen, by rotating every app role's password, restarting the
  compute so that no client that authenticated before stays connected, directly or through the
  pooler, and then ending every other session of it before the dump (rotation alone does not,
  because a connection opened before it keeps working;
  [Vercel on rotating secrets](https://vercel.com/docs/environment-variables/rotating-secrets)).
  Not verified on a real deployment.
- On Neon's transaction-mode pooler an idle client holds no backend, so a count of 0 says nothing
  about pooled clients without the compute restart. The restart also drops every other connection
  to that compute, the operator's included. Its console labels and API call are not verified.
- The worker's database check rests on its outbox relays' log, its `/health` `outbox` field and
  a session with this run's `application_name` on the database it was given; it proves a
  connection and a working query, not that every consumer is healthy. Any process given the
  worker's `DATABASE_URL` carries the same name, a recovery command run on the worker's machine
  included, so run none before the check; a second terminal the operator opens with the worker's
  named URL would match the query too. That Neon's endpoint passes `application_name` on to
  Postgres is not verified (the worker's client sends it, as shown on a local Postgres); if it does
  not, the query finds no row and the check fails, so it can stop a restore but not pass a wrong one.
  The name stays in the worker's `DATABASE_URL` secret after the restore; it is only a label.
- The records are only as good as the operator's reading of the Neon console: every later
  comparison is made against them, and the record-bound block proves that each connection reaches
  a server holding a certificate for the recorded host and a database of the recorded name, not
  that the record names the right project or branch (not verified).
- Past the point of no return there is no way back to the old cluster: a step that cannot be fixed
  leaves the apps it has not brought back off, on the new cluster, until it is. Its results are
  kept, not undone.

#### Passing the database password to psql

The runbooks' commands (`psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f …`) take a
**password-free** `DATABASE_URL` (no `:password@` in it). A password inside the URL is
part of psql's argv and shows in `ps` for as long as psql runs. Put it in `PGPASSWORD` instead,
typed so that it reaches neither argv nor the shell history, and unset it when done:

```bash
read -rs PGPASSWORD && export PGPASSWORD
psql "$DATABASE_URL" -X -c 'SELECT 1'
unset PGPASSWORD
```

On a logical restore, the dump, the load, the runbooks and the operator's checks do this inside the
block below, which also fixes where they connect.

#### Running psql on the recorded target

The logical restore's dump (step 4 of "Take the apps off", on the old cluster's record), its load,
its runbooks (steps 2 to 4 of the [database docs](../database/index.md#identity-schema)), their
checks, the session queries of step 4, the old-password check of step 4 and the operator's sessions
of step 1 of "Bring them back" run only through this block, never on a typed URL; the same holds for
`pg_dump` and `pg_restore`. libpq takes a connection setting from the URL first and, where the URL
leaves one out, from a `PG*` variable (`PGPORT`, `PGHOSTADDR`, `PGSERVICE`, `PGOPTIONS`, …), and a
query parameter of a typed URL can override its host and database. So the block builds the URL from
the record alone, `postgresql://<role>@<recorded host>/<recorded
database>?sslmode=verify-full&sslrootcert=system`, drops every exported `PG*` variable of the shell
before it reads the password into `PGPASSWORD`, stops if `compgen -e` still lists a `PG*` name
afterwards (`unset` cannot drop a readonly variable, and its failure does not stop the block), and
asks psql for `SELECT current_database()` first: it runs anything else only when that returns the
recorded database, and stops on any difference or failure. The block reads the list of `compgen -e`
one name per line (`while IFS= read -r name`) and the password with `IFS= read -rs`, so neither the
clearing, its re-check nor the password depends on the caller's `IFS`. psql's URL asks for
`sslmode=verify-full&sslrootcert=system`: libpq then checks that the server's certificate is signed
by a CA the system trusts and names the recorded host, where `sslmode=require` encrypts but accepts
any certificate. `sslrootcert=system` needs psql, pg_dump, pg_restore and libpq 16 or newer (`psql
--version`, `pg_dump --version`, `pg_restore --version`); an older libpq takes `system` for a file
name, finds no such file and refuses to connect, so the block stops at the probe. With an older one,
replace `sslrootcert=system` in the block with the path of the system's CA bundle, keeping
`sslmode=verify-full`: `sslrootcert=/etc/ssl/certs/ca-certificates.crt` on Debian and Ubuntu,
`sslrootcert=/etc/pki/tls/certs/ca-bundle.crt` on Fedora and RHEL. The limit: the check proves that
the server holds a certificate for the recorded host; that the recorded host is the right one rests
on the record's own check against the Neon console. Set at its top the record, as the bring-back
blocks take it, the role you connect as, `STEP`, `DUMP_DIR` for the dump and `DUMP_FILE` for the
load: `dump` writes the dump under `DUMP_DIR`, `restore` loads it from `DUMP_FILE`, `3` runs the
logical-restore runbook, `4` the reset-token runbook and then the session runbook, stopping at the
first that fails, `session` opens an interactive psql for the queries of step 4, the checks of 3 and
4 and the session counts of step 1, and `old-password` runs step 4's check that the old password is
refused. `dump` runs `pg_dump --format=custom --no-owner --no-privileges --file="$DUMP_FILE"
--dbname="$DATABASE_URL"` and `restore` runs `pg_restore --no-owner --no-privileges --exit-on-error
--single-transaction --dbname="$DATABASE_URL" -- "$DUMP_FILE"`, each with the password in
`PGPASSWORD`, never in argv. These two command lines are conservative and not verified against Neon:
`--no-owner` and `--no-privileges` leave out the old cluster's owners and grants, which the new one
need not have, and `--single-transaction` with `--exit-on-error` makes a load that fails leave
nothing behind. The dump holds every row, password hashes included, so it is kept outside the
checkout. `dump` takes `DUMP_DIR`, an existing directory outside the checkout, and `restore` takes
`DUMP_FILE`, the dump's path; each stops before it reads the password unless that path starts with
`/`, holds no control character and no `..` component, names an existing directory (for `restore`,
the file's directory) and, once `cd -P` and `pwd -P` have resolved every link in it, is neither the
current directory, the recovery checkout's root, nor under it, compared by identity (`-ef`) on each
directory up to `/`, so another name of the checkout does not hide it (the tests cover a symbolic
link, a junction on Windows; another name such as a bind mount of the checkout is not tested): a
value starting with `-` would reach pg_restore as an option, where a later `--dbname=` would take
the load away from the record, and the `--` before `"$DUMP_FILE"` ends pg_restore's options as well;
a path compared as typed could still reach the checkout through `..` or a symbolic link. Each also
stops before it reads the password when the resolved path holds a control character, since a link
can lead a clean typed path to a name with a newline. The block keeps a newline at the end of that
name too: command substitution strips every trailing newline from `pwd -P`'s output, which would
turn such a name into its sibling without the newline, so it appends a sentinel `x` and removes only
that and the newline `pwd` adds. `dump` also
stops before it reads the password unless your user owns `DUMP_DIR` (`[ -O ]`) and neither its group
nor others may write to it (`find -perm`), since whoever can write there could swap the dump's
directory for their own. `dump` also stops before it reads the password unless every directory on
the resolved path, from `/` down to `DUMP_DIR` itself, is owned by root or by your user and is not
writable by group or others unless it has the sticky bit (`find -user`, `find -perm`): another
account that may rename an entry in a directory above `DUMP_DIR` could swap the checked directory
for its own before `pg_dump` resolves the path again, and a sticky directory such as `/tmp` lets no
one rename an entry they do not own. On macOS `dump` also runs `ls -lde` on each directory above
`DUMP_DIR` on that path, from `/` down, and stops before it reads the password when one has an ACL
entry that grants something (an entry line with `allow`), since such an entry can let another
account rename what lies below without any mode bit showing it. Deny-only ACLs above `DUMP_DIR`
pass, such as the `group:everyone deny delete` entry macOS gives each home directory, since a deny
entry grants no one anything; `DUMP_DIR` itself, the new directory and the dump stay refused on any
ACL, since those pass their entries on to the dump. On Linux this needs no listing: an ACL entry that grants write widens the
mask, which shows in the group bits the `find -perm` test reads. `dump` runs only where these checks and `umask 077` mean something: unless
`command uname -s` prints `Linux` or `Darwin`, it stops before it reads the password, so a Windows
shell (Git Bash, Cygwin, or MSYS2's `MINGW*`, `MSYS*`, `UCRT64*` and `CLANG*` shells), an empty
answer and any other platform are refused. On Windows the owner and mode checks are synthetic, every
directory reading as owned by you and `drwxr-xr-x`, and `umask 077` does not limit the NTFS
permissions that the new directory and the file native `pg_dump.exe` creates inherit, so another
local account could read the dump. Under WSL `uname -s` prints `Linux`, so when `command uname -r`
holds `microsoft` or `Microsoft`, `WSL_DISTRO_NAME` is set, or `/proc/sys/fs/binfmt_misc/WSLInterop`
exists, `dump` stops there too, before it reads the password, whatever `DUMP_DIR` is: a Windows
drive can be mounted anywhere under WSL, not only under its automount root, and a resolved path does
not show which filesystem lies under it, so the block cannot verify that the dump stays private
there. The detection relies on these three signals only: on a custom kernel or setup that shows none
of them, telling WSL apart is the operator's responsibility. Take the dump from native Linux or
macOS. `command` keeps a shell function or alias named `uname` from changing the check. The block
runs in a fork of your shell, so the functions and aliases it inherits for `psql`, `pg_dump` and the
other tools are your own environment, not a trust boundary. `restore` and the other modes run on
Windows and under WSL too: they only read. `DUMP_DIR`'s own `[ -O ]` test is not
exercised, since a test cannot make a directory another user owns; the owner test of the directories
above it is exercised through a stubbed `find`. `restore` also stops before it reads the password
when `DUMP_FILE` ends in `/`, is a symbolic link, or lies in a directory whose name does not match
`ticketarena-dump.*`, the template of the directories `dump` makes. `dump` sets `umask 077`, creates
a new directory under `DUMP_DIR` with `mktemp -d`, which never reuses an existing one, and has
`pg_dump` write `identity.dump` into it, so it overwrites nothing and, on a local POSIX filesystem
only, keeps the dump private to your user. `DUMP_DIR` must not be on a network share (SMB or NFS), a
VM shared folder or a bind mount from another host: the block cannot detect these, since their mount
options can make the owner and the mode look private. `dump` refuses ACLs as well: before it reads
the password it stops when `DUMP_DIR` has one, after `mktemp -d` it stops when the new directory has
one and removes that directory, and after `pg_dump` it stops when the dump has one and deletes the
dump and its directory. An inherited ACL (macOS) or a default ACL (Linux) on `DUMP_DIR` passes to
the new directory and the dump, and can give another local account access to them past the owner,
mode and `umask 077` checks. On Linux the check needs GNU coreutils `ls` first on PATH, which marks
an entry that has an ACL with a `+` after its mode: unless `command ls --version` names `GNU
coreutils`, `dump` stops before it reads the password. BusyBox's `ls` marks no ACL, and how uutils'
`ls`, the default `ls` of Ubuntu 25.10 and 26.04 (`ls (uutils coreutils) …`), marks one is not
verified, so both are refused; on Ubuntu, install `coreutils-from-gnu` to put GNU's back. The check
trusts GNU `ls` to be built with ACL support, as distributions build it: one built without it marks
no ACL, and `dump` cannot tell. On macOS the check reads the ACL entries from `ls -lde`, which lists
them on lines below the entry's own, because the `@` that `ls -l` prints for extended attributes
hides the `+` of an ACL. There macOS's own `/bin/ls` must be first on PATH, since GNU `ls` from
Homebrew has no `-e`: when `ls -lde` cannot list `DUMP_DIR`, `dump` says so and stops. Git Bash's
`ls` is not involved: `dump` refuses Windows anyway. If it cannot remove the new directory it says
to delete it. If it cannot delete the dump it prints the same quoted `rm -- '…' && rmdir -- '…'`
command it prints after a dump, and if it deleted the dump but not its directory it prints only the
quoted `rmdir -- '…'`. `dump` stops unless `pg_dump` left a regular file there, not a link, and then
prints the dump's path, which `restore` takes as `DUMP_FILE`, and the dump's cleanup command, `rm --
'<dump file>' && rmdir -- '<its directory>'`, with both paths written out and quoted for bash. The
directory is made only after the probe, right before `pg_dump` opens the file, so nothing can be put
in its place between the check and the write. Once the restore is verified, when the apps run on the
new cluster, delete the dump with that printed command: it removes the one file and its then empty
directory, and nothing else. `old-password` reads the old password and then the new one, both with
`IFS= read -rs`, and first connects with the new one on the record's direct host and on its
`-pooler` host, `<first label>-pooler.<rest>`, as the web block derives it: each must return the
recorded database. Only then does it try the old password on each, with psql's error captured and
never printed, and it passes only when both fail with a refusal of the password for the block's
role, as Postgres words it, `password authentication failed for user "$DB_ROLE"`, or as Neon's TCP
proxy words it for a wrong SCRAM password, `password authentication failed for user '$DB_ROLE'`
(sent as an `ERROR`, `AuthError::PasswordFailed` in Neon's proxy source). The whole quoted role must
match, so a refusal for `'app28P01'` is not one for `app`. If a host name resolves to several
addresses, the check proves a refusal only on the address psql reached for the direct and for the
pooled endpoint, not on every address the names resolve to: once libpq gets an authentication
failure from one address, it does not try the others. It stops when the old password connects and on
any other failure, a host name that does not resolve, a TLS error or any other server error among
them. Such a failure says nothing about the password, and on an endpoint the new password cannot
reach, a refusal would prove nothing either. psql's error carries no SQLSTATE, so the block matches
the English text of the message: any other text stops it, a localized message included, and neither
form is verified against a live Neon endpoint. Under password authentication Postgres refuses a role
that does not exist with the same message, so the refusal cannot rule out a wrong role: the new
password's connection as that role on both endpoints is what does. The check proves only that the
string typed as the old password is refused; step 4 says where to copy it from. It prints `the old
password is refused on the direct and the pooled endpoint` when the check passes. A placeholder left
in or an empty value stops it before it reads the password. A record value or role holding `?`, `/`,
`@`, `#`, `,`, `:`, `&`, `%` or whitespace stops it too, before it reads the password. Run it from
the recovery checkout's root, so the runbooks' paths resolve; it runs in a subshell, so neither the
password nor the dropped variables leave it. Its first command is `set +x`, as in the bring-back
blocks, so a shell that traces commands (`set -x`) does not print a password or a URL the block
expands.

```bash
(
  set +x
  RECORD_HOST='<recorded host>'
  RECORD_DB='<recorded database>'
  DB_ROLE='<role>'
  STEP='<dump, restore, 3, 4, session or old-password>'
  DUMP_DIR='<dump directory>'
  DUMP_FILE='<dump file>'
  for value in "$RECORD_HOST" "$RECORD_DB" "$DB_ROLE"; do
    case "$value" in
      ''|*'<'*|*'>'*) echo "RECORD_HOST, RECORD_DB or DB_ROLE is empty or a placeholder: stop" >&2; exit 1 ;;
      *['?/@#,:&%']*|*[[:space:]]*)
        echo "RECORD_HOST, RECORD_DB or DB_ROLE holds a character a URL reads differently: stop" >&2; exit 1 ;;
    esac
  done
  case "$STEP" in
    dump|restore)
      if [ "$STEP" = dump ]; then
        # On Windows umask does not limit the NTFS permissions the dump inherits, and the owner and
        # mode checks below are synthetic: dump cannot make the dump private there. An allowlist,
        # since MSYS2's shells name themselves UCRT64_NT-..., CLANG64_NT-... and more; `command`
        # skips a shell function or alias named uname.
        os=$(command uname -s) || { echo "cannot tell the platform with uname -s: stop" >&2; exit 1; }
        case "$os" in
          Linux|Darwin) ;;
          *) echo "dump keeps the dump private only on Linux or macOS, not on \"$os\": take it from native Linux or macOS: stop" >&2
             exit 1 ;;
        esac
        release=$(command uname -r) || { echo "cannot tell the kernel release with uname -r: stop" >&2; exit 1; }
        # WSL reports Linux, but a Windows drive can be mounted anywhere there and pwd -P does not
        # show the filesystem under a path: whether the dump stays private cannot be verified. WSL
        # is told by any of three signals; a custom kernel that hides all three is not detected.
        wsl_interop='/proc/sys/fs/binfmt_misc/WSLInterop'
        under_wsl=
        case "$release" in
          *[Mm]icrosoft*) under_wsl=yes ;;
        esac
        if [ -n "${WSL_DISTRO_NAME-}" ] || [ -e "$wsl_interop" ]; then under_wsl=yes; fi
        if [ -n "$under_wsl" ]; then
          echo "dump does not run under WSL, where the filesystem under DUMP_DIR cannot be verified: take the dump from native Linux or macOS: stop" >&2
          exit 1
        fi
      fi
      if [ "$STEP" = dump ]; then name=DUMP_DIR path=$DUMP_DIR; else name=DUMP_FILE path=$DUMP_FILE; fi
      case "$path" in
        ''|*'<'*|*'>'*) echo "$name is empty or a placeholder: stop" >&2; exit 1 ;;
        *[[:cntrl:]]*) echo "$name holds a control character: stop" >&2; exit 1 ;;
        /*) ;;
        *) echo "$name is not an absolute path: stop" >&2; exit 1 ;;
      esac
      case "/$path/" in
        */../*) echo "$name holds a .. component: stop" >&2; exit 1 ;;
      esac
      if [ "$STEP" = dump ]; then
        parent=$path
        [ -d "$parent" ] || { echo "DUMP_DIR is not an existing directory: stop" >&2; exit 1; }
      else
        case "$path" in */) echo "DUMP_FILE ends in /: stop" >&2; exit 1 ;; esac
        parent=${path%/*}/
        [ -d "$parent" ] || { echo "DUMP_FILE is not in an existing directory: stop" >&2; exit 1; }
      fi
      # $(…) strips every trailing newline, so a name ending in one would become its sibling without
      # it: the x keeps the real name, and %?x drops only it and the newline pwd adds.
      resolved=$(cd -P -- "$parent" && pwd -P && printf x) || { echo "$name cannot be resolved: stop" >&2; exit 1; }
      resolved=${resolved%?x}
      # A link can lead a clean typed path to a name with a newline, which the walks and the
      # printed cleanup command would misread.
      case "$resolved" in
        *[[:cntrl:]]*) echo "$name resolves to a path holding a control character: stop" >&2; exit 1 ;;
      esac
      # Typed text proves nothing about where a path lands, and one directory can have several
      # names (a link, a mount): each directory up to / is compared with the checkout by identity.
      dir=$resolved
      while :; do
        if [ "$dir" -ef . ]; then
          echo "$name lies in the checkout once links are resolved: stop" >&2; exit 1
        fi
        [ "$dir" = / ] && break
        dir=${dir%/*}
        [ -n "$dir" ] || dir=/
      done
      if [ "$STEP" = dump ]; then
        # Whoever else may write to DUMP_DIR could swap the dump's directory for their own.
        [ -O "$resolved" ] || { echo "DUMP_DIR is not owned by your user: stop" >&2; exit 1; }
        writable=$(find "$resolved" -maxdepth 0 \( -perm -020 -o -perm -002 \)) ||
          { echo "cannot read the mode of DUMP_DIR: stop" >&2; exit 1; }
        [ -z "$writable" ] || { echo "DUMP_DIR is writable by group or others: stop" >&2; exit 1; }
        # pg_dump resolves the path again when it writes: another account that may rename an entry
        # in any directory above DUMP_DIR could swap the checked directory for its own. A sticky
        # directory such as /tmp lets no one rename an entry they do not own.
        component=/
        rest=${resolved#/}
        while :; do
          trusted=$(find "$component" -maxdepth 0 \( -user 0 -o -user "$EUID" \) \
            ! \( \( -perm -0002 -o -perm -0020 \) ! -perm -1000 \)) ||
            { echo "cannot read the owner and mode of '$component': stop" >&2; exit 1; }
          [ -n "$trusted" ] || { echo "'$component' can be changed by another account: stop" >&2; exit 1; }
          [ -n "$rest" ] || break
          case "$rest" in
            */*) component=${component%/}/${rest%%/*}; rest=${rest#*/} ;;
            *) component=${component%/}/$rest; rest= ;;
          esac
        done
        # An inherited (macOS) or default (Linux) ACL on DUMP_DIR passes to the new directory and
        # the dump past the owner, mode and umask checks. GNU ls marks an ACL with a + after the
        # mode; BusyBox's marks none, and how uutils' marks one is not verified, so both are
        # refused. macOS ls -l shows @ for extended attributes in place of the +, so there the ACL
        # entries ls -lde lists below the entry's own line are read instead.
        if [ "$os" = Linux ]; then
          ls_version=$(command ls --version 2>/dev/null) || ls_version=
          case "$ls_version" in
            *'GNU coreutils'*) ;;
            *) echo "dump needs GNU coreutils ls first on PATH to see ACLs (BusyBox's and uutils' ls are not checked; on Ubuntu install coreutils-from-gnu): stop" >&2; exit 1 ;;
          esac
        fi
        # Prints acl or none, and fails when the entry cannot be listed.
        acl_state() {
          local listing mode rest
          if [ "$os" = Darwin ]; then
            listing=$(command ls -lde -- "$1") || return 1
            if [[ $listing == *$'\n'* ]]; then echo acl; else echo none; fi
          else
            listing=$(command ls -ld -- "$1") || return 1
            IFS=' ' read -r mode rest <<< "$listing"
            if [[ $mode == *+* ]]; then echo acl; else echo none; fi
          fi
        }
        # macOS only. Prints allow or none, and fails when the entry cannot be listed. A deny-only
        # entry, such as the everyone deny delete macOS puts on every home directory, grants no
        # other account anything; an entry line of the ls -le form ' N: <who> allow <perms>' may.
        acl_grants() {
          local listing line
          listing=$(command ls -lde -- "$1") || return 1
          # The entry's own line holds its name, which may itself read ' allow '.
          [[ $listing == *$'\n'* ]] || { echo none; return 0; }
          while IFS= read -r line; do
            case "$line" in
              *' allow '*) echo allow; return 0 ;;
            esac
          done <<< "${listing#*$'\n'}"
          echo none
        }
        if ! state=$(acl_state "$resolved"); then
          # GNU ls, from Homebrew say, has no -e, so on macOS a failure is most likely the wrong ls.
          if [ "$os" = Darwin ]; then
            echo "cannot list DUMP_DIR with ls -lde: macOS's own /bin/ls must be first on PATH (GNU ls from Homebrew has no -e): stop" >&2
          else
            echo "cannot list DUMP_DIR: stop" >&2
          fi
          exit 1
        fi
        [ "$state" = none ] ||
          { echo "DUMP_DIR has an ACL, which may give others access to the dump: stop" >&2; exit 1; }
        # On macOS an ACL entry on a directory above DUMP_DIR can let another account rename what
        # lies below without any mode bit showing it. Only an allow entry can; nothing above passes
        # entries into the dump, so deny-only ACLs pass here while DUMP_DIR stays strict. On Linux an
        # ACL entry that grants write widens the mask, which shows in the group bits, so the find
        # walk above already refuses it.
        if [ "$os" = Darwin ]; then
          component=/
          rest=${resolved#/}
          while [ -n "$rest" ]; do
            state=$(acl_grants "$component") ||
              { echo "cannot list '$component' with ls -lde: stop" >&2; exit 1; }
            [ "$state" = none ] ||
              { echo "'$component' has an ACL that allows access, which may let another account rename what lies below: stop" >&2; exit 1; }
            case "$rest" in
              */*) component=${component%/}/${rest%%/*}; rest=${rest#*/} ;;
              *) component=${component%/}/$rest; rest= ;;
            esac
          done
        fi
      else
        case "${resolved##*/}" in
          ticketarena-dump.*) ;;
          *) echo "DUMP_FILE is not in a ticketarena-dump.* directory dump made: stop" >&2; exit 1 ;;
        esac
        [ ! -L "$path" ] || { echo "DUMP_FILE is a symbolic link: stop" >&2; exit 1; }
      fi ;;
    3|4|session) ;;
    old-password)
      case "$RECORD_HOST" in
        *.*) ;;
        *) echo "RECORD_HOST has no domain to derive its -pooler host from: stop" >&2; exit 1 ;;
      esac ;;
    *) echo "STEP is neither dump, restore, 3, 4, session nor old-password: stop" >&2; exit 1 ;;
  esac
  exported=$(compgen -e) || { echo "cannot list the exported variables: stop" >&2; exit 1; }
  while IFS= read -r name; do
    case "$name" in PG*) unset "$name" ;; esac
  done <<< "$exported"
  exported=$(compgen -e) || { echo "cannot list the exported variables: stop" >&2; exit 1; }
  while IFS= read -r name; do
    case "$name" in PG*) echo "$name is still exported, so it may be readonly: stop" >&2; exit 1 ;; esac
  done <<< "$exported"
  if [ "$STEP" = old-password ]; then
    IFS= read -rs OLD_PASSWORD && [ -n "$OLD_PASSWORD" ] || { echo "no old password read: stop" >&2; exit 1; }
  fi
  IFS= read -rs PGPASSWORD && [ -n "$PGPASSWORD" ] || { echo "no password read: stop" >&2; exit 1; }
  export PGPASSWORD
  DATABASE_URL="postgresql://$DB_ROLE@$RECORD_HOST/$RECORD_DB?sslmode=verify-full&sslrootcert=system"
  connected=$(psql "$DATABASE_URL" -X -A -t -v ON_ERROR_STOP=1 -c 'SELECT current_database()') ||
    { echo "psql could not reach the record: stop, nothing was changed" >&2; exit 1; }
  if [ "$connected" != "$RECORD_DB" ]; then
    echo "psql reached another database than RECORD_DB: stop, nothing was changed" >&2; exit 1
  fi
  case "$STEP" in
    dump)
      umask 077
      quote="'\\''"
      dump_dir=$(mktemp -d "$resolved/ticketarena-dump.XXXXXXXX") ||
        { echo "cannot create a new directory in DUMP_DIR: stop" >&2; exit 1; }
      if ! state=$(acl_state "$dump_dir") || [ "$state" != none ]; then
        left=
        rmdir -- "$dump_dir" || left=": could not remove '${dump_dir//\'/$quote}': delete it"
        echo "the dump's new directory has an ACL or cannot be listed, which may give others access to the dump: stop$left" >&2
        exit 1
      fi
      DUMP_FILE="$dump_dir/identity.dump"
      pg_dump --format=custom --no-owner --no-privileges --file="$DUMP_FILE" --dbname="$DATABASE_URL" ||
        { echo "pg_dump failed: stop, this dump is not valid: delete $dump_dir" >&2; exit 1; }
      [ -f "$DUMP_FILE" ] && [ ! -L "$DUMP_FILE" ] ||
        { echo "the dump is not a regular file: stop, this dump is not valid: delete $dump_dir" >&2; exit 1; }
      cleanup="rm -- '${DUMP_FILE//\'/$quote}' && rmdir -- '${dump_dir//\'/$quote}'"
      if ! state=$(acl_state "$DUMP_FILE") || [ "$state" != none ]; then
        if rm -f -- "$DUMP_FILE" && rmdir -- "$dump_dir"; then
          echo "the dump has an ACL or cannot be listed, which may give others access to it: stop, the dump was deleted" >&2
        elif [ ! -e "$DUMP_FILE" ]; then
          echo "the dump has an ACL or cannot be listed, which may give others access to it: stop, could not remove the dump's directory after deleting the dump: delete it with rmdir -- '${dump_dir//\'/$quote}'" >&2
        else
          echo "the dump has an ACL or cannot be listed, which may give others access to it: stop, could not delete the dump: delete it with $cleanup" >&2
        fi
        exit 1
      fi
      echo "the dump is $DUMP_FILE: set it as DUMP_FILE for STEP='restore'"
      echo "the dump's cleanup, once the restore is verified: $cleanup" ;;
    restore)
      pg_restore --no-owner --no-privileges --exit-on-error --single-transaction --dbname="$DATABASE_URL" -- "$DUMP_FILE" ||
        { echo "pg_restore failed: stop" >&2; exit 1; } ;;
    3)
      psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f packages/db/prisma/runbooks/logical-restore-reset-requests.sql ||
        { echo "the logical-restore runbook failed: stop" >&2; exit 1; } ;;
    4)
      psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f packages/db/prisma/runbooks/restore-invalidate-reset-tokens.sql ||
        { echo "the reset-token runbook failed: stop" >&2; exit 1; }
      psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f packages/db/prisma/runbooks/restore-revoke-sessions.sql ||
        { echo "the session runbook failed: stop" >&2; exit 1; } ;;
    session)
      psql "$DATABASE_URL" -X ;;
    old-password)
      # A refusal counts only where the new password reaches the record: on an endpoint the role
      # cannot reach at all, the old password's failure would prove nothing.
      POOLED_URL="postgresql://$DB_ROLE@${RECORD_HOST%%.*}-pooler.${RECORD_HOST#*.}/$RECORD_DB?sslmode=verify-full&sslrootcert=system"
      connected=$(psql "$POOLED_URL" -X -A -t -v ON_ERROR_STOP=1 -c 'SELECT current_database()') ||
        { echo "the new password does not connect on the pooled endpoint: stop" >&2; exit 1; }
      if [ "$connected" != "$RECORD_DB" ]; then
        echo "the pooled endpoint reached another database than RECORD_DB: stop" >&2; exit 1
      fi
      for endpoint in direct pooled; do
        if [ "$endpoint" = direct ]; then url=$DATABASE_URL; else url=$POOLED_URL; fi
        # stderr only, into a variable: psql's message names the reason and never the password.
        if refusal=$(PGPASSWORD="$OLD_PASSWORD" psql "$url" -X -v ON_ERROR_STOP=1 -c 'select 1' 2>&1 >/dev/null); then
          echo "the old password still connects on the $endpoint endpoint: stop, an app writer may still be connected" >&2; exit 1
        fi
        # psql prints no SQLSTATE here: only an English refusal for this whole role counts, as
        # Postgres quotes it or as Neon's proxy does.
        case "$refusal" in
          *"password authentication failed for user \"$DB_ROLE\""*|*"password authentication failed for user '$DB_ROLE'"*) ;;
          *) echo "the old password failed on the $endpoint endpoint for another reason than a refused password: stop" >&2; exit 1 ;;
        esac
      done
      echo "the old password is refused on the direct and the pooled endpoint" ;;
  esac
)
```

`read -rs` takes the password without echoing it, and the URL carries none, so it reaches neither
argv nor the output. `current_database()` checks the database; the host is the record's because the
URL holds nothing else and no `PG*` variable is left to override it, while `inet_server_addr()` is
not compared, for the reason given in step 1 of "Bring them back". The block's tests run it with
`PGHOST`, `PGHOSTADDR`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGSERVICE`, `PGOPTIONS` and a wrong
`PGPASSWORD` exported in the parent shell, through real psql on a local Postgres, and it still
reaches the recorded database, and run `dump` and then `restore` through real `pg_dump` and
`pg_restore` from one fixture database into an empty one (`the record-bound psql block`,
`packages/db/src/logical-restore-runbook.test.ts`). The tests also run it with stubbed tools under a
parent `IFS` of `G` and of the empty string. They run `dump` and `restore` with a `DUMP_DIR` or
`DUMP_FILE` of `--dbname=postgresql://other/x`, of `-x`, relative, holding a newline or a tab, in
the checkout, reaching it through `..` or through a linked directory (a junction on Windows), or in
a directory that does not exist: each stops before psql, pg_dump or pg_restore runs. Two dumps into
one `DUMP_DIR` land in two new directories, and the stubbed pg_dump sees `umask` 0077. They run
`restore` with a `DUMP_FILE` outside a `ticketarena-dump.*` directory, a symbolic link (a junction
on Windows) or a path ending in `/`, and `dump` with a pg_dump stub that leaves a directory or a
link where the dump should be: each stops. With `ls` stubbed as a script on the guard PATH (`command
ls` skips shell functions) that marks an ACL, with `+` as GNU does or, with `uname` answering
Darwin, with an ACL entry line under an `ls -lde` first line ending in the `@` of an xattr, `dump`
stops before it reads the password, with empty stdin, when `DUMP_DIR` is marked, stops before
`pg_dump` and leaves no directory when the new directory is marked, and stops without printing a
path and leaves neither the dump nor its directory when the dump is marked; unmarked, with one `ls
-lde` line with or without `@` on macOS, it lists `DUMP_DIR`, the new directory and the dump, and
dumps. With `uname` answering Linux and an `ls --version` that prints BusyBox's banner or uutils'
first line, or fails, `dump` stops before it reads the password; by default the stub answers
`--version` with GNU coreutils' first line and takes a listing's mode from `stat`, so the host's own
`ls`, uutils' say, decides no stubbed test. With `uname` answering Darwin and an `ls -lde` that
fails as GNU `ls` does, `dump` stops before it reads the password and says macOS's own `/bin/ls`
must be first on PATH. With `rm` and `rmdir` failing, the refusal of a marked dump prints the quoted
cleanup command and that of a marked new directory says to delete it; with only `rmdir` failing, the
refusal of a marked dump deletes the dump and prints only the quoted `rmdir` of its now empty
directory. With a real ACL and an `ls` chosen by path, `dump` refuses a `DUMP_DIR` with a default
ACL on Linux (`setfacl -d` and `/usr/bin/ls` or `/bin/ls`, which must be GNU coreutils', both of
which the test requires there, failing rather than skipping) and an inheritable one next to an xattr
on macOS (`chmod +a`, `xattr -w`, `/bin/ls`); on Windows the test asserts that Git Bash's `ls` does
not mark an inheritable NTFS entry for Everyone. `dump` refuses a `DUMP_DIR` that its group or
others may write to on Linux; with `uname` answering Linux, the test asserts that Git Bash's
synthetic modes accept it, which is why `dump` refuses Windows itself. `dump` refuses a `DUMP_DIR`
under a directory that group or others may write to without the sticky bit, naming that directory,
and dumps under a sticky world-writable one, where the platform has modes; with `find` stubbed so
that a directory above `DUMP_DIR`, or `/` itself, fails its owner test as one another uid owns, it
stops before it reads the password; and it asks `find` about every directory from `/` down to
`DUMP_DIR`, in that order. `uname` is stubbed as a script on the guard PATH, since `command uname`
skips shell functions. With `uname -s` stubbed as `MINGW64_NT-…`, `MSYS_NT-…`, `CYGWIN_NT-…`,
`UCRT64_NT-…`, `CLANG64_NT-…`, `CLANGARM64_NT-…`, `FreeBSD` or nothing, or failing, or `uname -r`
failing, `dump` stops before it reads the password and runs no `pg_dump`, while `restore` and step 3
still run; `Darwin` dumps, and a parent shell's function named `uname` changes nothing. With a WSL
`uname -r` (`microsoft` or `Microsoft`), `dump` stops before it reads the password with a fixed
`DUMP_DIR` under `/mnt/` and one outside it, neither of which exists, so the location does not
matter, while `restore` still runs. With `WSL_DISTRO_NAME` set, or with the block's `WSLInterop`
path pointed at an existing path, while `uname` says plain Linux, `dump` stops the same way and
`restore` still runs. These `dump` runs get empty stdin, so a password read before the WSL check
would show as the missing-password error; elsewhere the tests point that path at a file that does
not exist and pass the guard bash no inherited `WSL_DISTRO_NAME`, so a WSL host does not decide
them. With the system's own `uname`, the test asserts that `dump` stops on Windows and under WSL
(there with the WSL message and no psql call) and runs elsewhere; the real `pg_dump` and
`pg_restore` run puts a `uname` answering Linux on PATH on Windows and under WSL. A `DUMP_DIR`
holding a space goes through `dump` and then `restore` with the printed path. The cleanup command it
prints, for a `DUMP_DIR` holding a quote and a space, removes the dump and its directory and nothing
else. They run `old-password` with a psql stub that answers by password and endpoint, with psql's
error text and no SQLSTATE: it passes only when the new password reaches the record on both
endpoints and the old one is refused for the role on both, and stops when the new password fails on
either, when the old one connects, and when the old one fails for a host name, a TLS error, another
server error, a `28P01` inside a role name (`too many connections for role "app28P01"`), the refusal
in German, or Neon's single-quoted refusal for another role or for `'app28P01'`; Neon's
single-quoted refusal for the role passes on either endpoint and on both. Under a parent `IFS` of
`G` both passwords keep their `G`. Under a parent `set -x`, neither the record-bound block nor a
bring-back block prints a password or the URL to stderr.
