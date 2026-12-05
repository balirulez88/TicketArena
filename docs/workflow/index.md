# Agent Workflow & Quality Gate

[← System map](../index.md)

Pages here: [code review focus](code-review.md) (what every reviewer checks) and the frozen
[harness v1](harness-v1.md) (the Ralph loop and its sandbox, kept as a record).

## Pipeline

The devflow Claude Code plugin drives the work; its
settings are in [`.devflow/config.json`](../../.devflow/config.json).

| Step | Command                                       | Output                                            |
| ---- | --------------------------------------------- | ------------------------------------------------- |
| 1    | `/devflow:grill-me`                           | Shared understanding, decisions                   |
| 2    | `/devflow:to-spec`                            | `docs/specs/<feature>.md`                         |
| 3    | `/devflow:to-tickets`                         | `issues/<NN>-<slug>.md`                           |
| 4    | `/devflow:run` or `/devflow:implement-change` | One commit per ticket on a `devflow/run-*` branch |
| 5    | inside step 4: final verification and publish | A pull request, CI checked on its exact head      |

A run takes at most three tickets, one at a time: test-first implementation, the gate, the
project docs and a Hungarian learning note per ticket, then two read-only reviews (spec and
security). After the last ticket the run verifies the committed head once more (the gate, the
build and E2E checks below, a review of the E2E screenshots), pushes its branch and opens a pull
request. It never merges and never deploys: a human reviews and merges. `/devflow:status`,
`/devflow:stop` and `/devflow:resume` work during a run.

No money or cumulative time budget ends a run: slow hardware and repeated Docker builds must not
fail a productive ticket. devflow limits each single operation instead (`limits` in the config):
a command such as the gate 60 minutes (`commandMinutes`; the serial gate takes about 5 here), the
build and E2E checks 45 minutes each (`checks.<name>.timeoutMinutes`), the CI wait 60, one git
or GitHub call 5, and a run pauses for a human when the same failure comes back 3 times
(`repeatedFailures`). At a deadline devflow ends the command's whole process tree; the E2E
runner's own trees are registered with it (`DEVFLOW_PROC_REGISTRY`). The tests' own timeouts are
unchanged.

## Quality gate

`pnpm run verify:gate` = `lint` → `typecheck` → `test` → `test:tooling`. All must pass with zero
warnings. It is the devflow gate (`pnpm infra:up` first) and the CI job **Quality gate**.

- **Biome** (`biome ci --error-on-warnings`): lint, formatting, import order. A warning is a
  failure. Fix with `pnpm run format`; never by loosening `biome.json` or `biome-ignore`.
  Excluded: vendored `skills/` (kept verbatim to upstream), generated code, `pnpm-lock.yaml`.
  The one disabled rule, `useLiteralKeys`, contradicts TypeScript's
  `noPropertyAccessFromIndexSignature`, which deliberately forces `process.env["X"]` so that
  unvalidated env access stands out.
- **TypeScript** strict, plus `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
  `noPropertyAccessFromIndexSignature`.
- **Vitest** behaviour tests at agreed seams: unit **and** integration tests in one gate
  ([ADR 0010](../adr/0010-real-infrastructure-tests.md)). Each package keeps its own Vitest
  `fsModuleCache` (`<package>/node_modules/.vitest-cache`). Vitest 5's default is one cache at the
  workspace root, which every one of Turbo's parallel Vitest processes wiped at startup after a
  lockfile change; on Windows that failed intermittently with
  `ENOTEMPTY: directory not empty, rmdir '...\node_modules\.vitest-cache'`.
  `scripts/vitest-cache.test.mjs` resolves every package's config and keeps it that way.
  Turbo runs the packages' tests one package at a time (`turbo run test --concurrency=1`); Vitest
  still runs each package's files in parallel. Measured on an 8-core Windows workstation
  (2026-11-30, `--force`): every run with 2, 4 or 10 packages at once failed on an integration
  timeout (messaging, worker, control-center, contracts; 6 of 6 runs), while one package at a
  time passed. The timeouts are load, not defects: each failing package passes alone. An
  unattended run must not read a load timeout as a broken ticket, so the gate pays the minutes.
  The tests themselves are unchanged: real services, no retries.
- **Tooling tests** (`test:tooling`): `node:test` for the scripts in `tooling/`.

`pnpm run check` is a short name for `verify:gate`. The frozen harness's self-tests
(`test:harness`, `check:debt`) no longer have a script on `main`; they live at the `harness-v1` tag
([harness v1](harness-v1.md#harness-self-tests), [ADR 0028](../adr/0028-devflow-replaces-harness-v1.md)).

## Build and E2E

Two more checks run on the final head of every devflow run and in the CI job **Build and E2E**:

- **`pnpm run verify:build`** ([`tooling/build-profile.mjs`](../../tooling/build-profile.mjs)):
  a clean production build of the web app whose environment holds only the toolchain's own
  variables (an allowlist: `PATH`, home, temp and locale folders, the Windows system folders,
  `npm_config_*` without credentials), so no application setting or credential reaches it under
  any name. It deletes `apps/web/.next` first, so no cache can hide a dependency, and refuses
  to run while `apps/web` has a `.env*` file Next.js would load. The web app validates its
  configuration lazily, when a request first needs a value
  ([`env.ts`](../../apps/web/src/server/env.ts)), so the build needs none and validation stays on.
- **`pnpm run verify:e2e`** ([`apps/e2e`](../../apps/e2e/run.mjs)): Playwright (Chromium) against
  that build (`next start`) and the real worker. Needs Docker and `pnpm infra:up`. Each run is
  isolated, so concurrent runs in different checkouts (worktrees) cannot destroy each other and
  none touches `pnpm dev:local`'s data or worker:
  - its own database `ticketarena_e2e_<run id>` on the compose Postgres, created from the
    migrations and the seed and dropped at the end; the run id is `DEVFLOW_RUN` (or `local`)
    plus a random suffix;
  - its own Redis, Upstash-compatible REST proxy and NATS JetStream server: throwaway containers
    of the compose images on a Docker network of its own (`ticketarena-e2e-<run id>`), removed at
    the end, so no waiting-room key, metric or message outlives the run;
  - free ports for the web app and the worker health endpoint, unless `E2E_WEB_PORT` /
    `E2E_WORKER_PORT` fix them; fresh throwaway secrets.

  Every container, network and database is labelled with its owner (host, platform, pid). A run
  first removes whatever belongs to an exited owner on this host and platform, so a run killed
  outright (a timeout, `taskkill /F`) is cleaned up by the next one; a resource whose owner it
  cannot read (from before owners were recorded, such as the old shared `ticketarena_e2e`
  database) is only reported, for a human to remove. Each command a run starts (migrations,
  seed, the web app and the worker, Playwright) is an owned process tree
  ([`process-tree.mjs`](../../apps/e2e/process-tree.mjs)): its own process group on POSIX,
  registered with devflow's supervisors (`DEVFLOW_PROC_REGISTRY`), `taskkill /t` on Windows. The
  run starts the servers itself, not through Playwright's `webServer`, which puts each in a
  process group that neither the run nor a supervisor reaches. On
  SIGINT/SIGTERM (Ctrl+Break, SIGBREAK, on Windows) the run ends the whole tree, starts nothing
  new, lets an in-flight provisioning step finish (bounded) and only then drops the database and
  the containers; each resource's removal is registered before it is created, so an interrupted
  creation is removed too. The Docker client uses a hidden console on Windows so Ctrl+Break
  does not cut its request short while the daemon is still creating a resource.
  `node tooling/e2e-interrupt.mjs <provisioning|running> <signal>`
  interrupts a real run and checks that nothing of it is left (containers, network, database,
  ports) while a foreign run's resources and the dev services survive; after SIGKILL it checks
  that the next run removes the leftovers. The diagnostic also stops its own unfinished runner
  and removes its sentinel resources when startup or a wait fails. CI runs it with SIGTERM, SIGINT and SIGKILL after the
  suite. `E2E_REDIS_URL` with `E2E_REDIS_REST_URL` and
  `E2E_REDIS_REST_TOKEN` (all three or none), or `E2E_NATS_URL`, use existing servers instead,
  which the run neither cleans nor removes. One checkout still runs one E2E at a time: its build,
  screenshots and Playwright report are per checkout.
  - [`purchase.spec.ts`](../../apps/e2e/tests/purchase.spec.ts): two buyers queue for an event
    whose sale starts in 20 s, are admitted, one holds and buys a seat (mock payment, order
    confirmed) while the other sees it held, then sold; a reload restores a hold; an order placed
    after its hold expired is refused, and another buyer then sees that seat available and holds
    it. Any page error, console error, failed request or HTTP error response fails the test; a
    buyer may expect exactly one refusal by endpoint, status and business error
    (`expectFailure`), which then also has to happen.
  - [`seat-map-stream.spec.ts`](../../apps/e2e/tests/seat-map-stream.spec.ts): a seat held in one
    browser shows as held in another over the live stream, without a reload or a `seats.map` request.
  - Screenshots and `screenshots.json` (page, viewport, state of each image) go to
    `DEVFLOW_ARTIFACTS_DIR` when devflow runs the check, else to `apps/e2e/artifacts/`. A run
    removes only the screenshots the previous run's `screenshots.json` lists there, never the
    folder, and refuses a folder that is a filesystem root, the project, the home folder or one
    containing them. The Playwright report and failure traces to `apps/e2e/playwright-report/` and `test-results/`.

## Integration test infrastructure

Integration tests run against real **Postgres 17, Redis 7 and NATS JetStream**, never mocks, plus
an Upstash-compatible REST endpoint (serverless-redis-http in front of the same Redis) for the
Upstash adapters.

| Where         | Services come from                                        | `TEST_*` variables come from   |
| ------------- | --------------------------------------------------------- | ------------------------------ |
| Developer     | `pnpm infra:up` (`docker-compose.yml`)                    | `.env.test` (copy the example) |
| CI            | the same `docker-compose.yml` in GitHub Actions           | the workflow                   |
| Ralph sandbox | native processes started by `scripts/sandbox-services.sh` | the entrypoint                 |
- `TEST_DATABASE_URL`, `TEST_REDIS_URL`, `TEST_NATS_URL` are required. A missing one **fails**
  the run with a message naming it; integration tests are never skipped.
- `TEST_UPSTASH_REDIS_REST_URL` / `TEST_UPSTASH_REDIS_REST_TOKEN` are optional and default to the
  compose `redis-http` service (`http://localhost:8079`, token `ticketarena`), so CI needs no
  extra variables. The frozen Ralph sandbox does not run this service.
- `@ticketarena/test-infra` (test-only package, the one place test code reads the environment)
  provides the isolation helpers; packages with integration tests register its global setup.
- **Isolation per test file**, so files run in parallel:
  - `setupTestDatabase()`: a fresh database cloned from a migrated template. The global setup
    builds the template once per migration set (its name hashes the migrations) by applying the
    committed migration SQL; clones and template builds are serialized by a Postgres advisory
    lock. The clone is dropped after the file.
  - `setupEmptyTestDatabase()`: a fresh database with no migration applied, for tests that apply
    migrations themselves (the duplicate-venue merge test); dropped after the file.
  - `setupTestRedis()`: a unique key prefix, deleted after the file.
  - `setupRedisStandIn(mode)`: a local TCP stand-in in front of the test Redis, on one fixed port,
    that a test switches between `forward`, `silent` (accepts, never answers) and `closed`
    (refused) to test Redis outages on a real client; a unique key prefix, deleted after the file.
  - `setupTestUpstash()`: the REST endpoint, its token, a unique key prefix (deleted through the
    endpoint after the file) and `command(args)` for raw commands.
  - `setupTestNats()`: a unique stream-name prefix and root subject token; streams deleted after.
- Versions are pinned identically in `docker-compose.yml` and the sandbox `Dockerfile`; NATS
  uses one shared config (`infra/nats/nats.conf`, JetStream with `sync_interval: always`).
  `docker-compose.yml` holds a copy instead of mounting it, so that `pnpm infra:up` in another
  worktree does not replace the container under a running test.
- Compose publishes Postgres on host port **55432**, not 5432, so a natively installed Postgres
  cannot shadow it. Redis and NATS keep their default ports; the REST proxy is on **8079**.
- Stale template databases from old migration sets accumulate harmlessly; `pnpm infra:reset`
  wipes all local service data.

## CI

`.github/workflows/ci.yml` runs on every push and pull request, on the same
`docker-compose.yml` services; actions are pinned to commit SHAs. Its two jobs are the checks a
devflow pull request waits for:

- **Quality gate**: `pnpm run verify:gate`, then the check that the frozen debt register is
  unchanged.
- **Build and E2E**: `verify:build`, then `verify:e2e`; the screenshots, the Playwright report
  and failure traces are uploaded as the `e2e-<sha>` artifact (kept 14 days).

`.github/workflows/deploy.yml` deploys production after `CI` succeeds on a push to `main`
(migrations, then Vercel and Fly.io); see [operations](../operations/deployment.md#deploy-workflow).
Both jobs must pass, so a failing E2E also holds the deploy.

## Independent review

A devflow run reviews each ticket with its read-only spec and security reviewers, which read
[code-review.md](code-review.md). The pull request then gets a final review independent of the
implementing agent. The Ralph-era review gate is described in
[harness v1](harness-v1.md#independent-review).

## Technical debt register

[`docs/technical-debt.md`](../technical-debt.md) is a frozen record from the harness-v1 era: runs
do not update it and CI checks it stays byte-for-byte unchanged. How Ralph maintained it:
[harness v1](harness-v1.md#technical-debt-register).
