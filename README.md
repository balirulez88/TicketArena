# TicketArena

A high-traffic ticket booking platform with a fair **digital waiting room**, built as a portfolio
project in distributed-systems design and agentic, test-driven development.

> **Status:** baseline infrastructure. Domain features are being designed through the
> `/grill-me` → `/to-spec` → `/to-tickets` workflow and land as green vertical slices.

## Problems it tackles

- **Traffic spikes at on-sale:** demand is absorbed by a Redis-backed waiting room so checkout
  and Postgres see only admitted buyers.
- **Fairness:** buyers are admitted in a defensible order, not by retry speed.
- **No overselling:** a seat is sold at most once under concurrent attempts.
- **Reliable async integration:** payments and notifications are driven by a transactional
  outbox, so no event is lost or sent for a rolled-back booking.

Architecture map: [`docs/index.md`](docs/index.md). Decisions: [`docs/adr/`](docs/adr/index.md).

## Tech stack

| Concern         | Choice                                                                        |
| --------------- | ----------------------------------------------------------------------------- |
| Monorepo        | Turborepo + pnpm workspaces                                                   |
| Language        | TypeScript (strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) |
| Web             | Next.js App Router, Tailwind CSS v4, shadcn/ui, Zustand                       |
| API             | tRPC v11 + TanStack Query, superjson                                          |
| Database        | Neon PostgreSQL, Prisma 7 (Neon driver adapter)                               |
| Waiting room    | Upstash Redis                                                                 |
| Async messaging | Transactional outbox → Kafka or NATS (decision pending)                       |
| Quality gate    | Biome (warnings fail the build), tsc, Vitest                                  |

## Getting started

Requires Node 24, pnpm 12 (`corepack enable pnpm`) and Docker (for the test services).

```bash
pnpm install
pnpm dev:local                # the whole system locally: http://localhost:3000
```

`pnpm dev:local` starts the docker compose services (Postgres 17, Redis 7 with its
Upstash-compatible REST proxy, NATS JetStream), applies the migrations, seeds the catalog, and
runs the web app and the worker together until Ctrl+C. The worker is what admits buyers from the
waiting room, relays the outbox, takes the mock payments and sends notifications, so a purchase
completes only with it running; `pnpm dev` alone starts just the web app. The first run writes
`.env.dev` (git-ignored) with values matching `docker-compose.yml` and fresh secrets, including
the `/admin` password. The services keep running afterwards: `pnpm infra:down` stops them,
`pnpm infra:reset` also wipes their data. Other ports: `PORT=3001 WORKER_PORT=8081 pnpm dev:local`, or set them in `.env.dev`.

Tests:

```bash
pnpm infra:up                 # the same compose services
cp .env.test.example .env.test
pnpm run verify:gate          # lint + typecheck + unit and integration tests + tooling tests
pnpm run verify:build         # clean production build, no app settings or secrets needed
pnpm run verify:e2e           # Playwright on that build (Docker; first: pnpm --filter
                              # @ticketarena/e2e exec playwright install chromium)
```

On Linux the gate needs GNU coreutils `ls` (on Ubuntu 25.10 and later, install
`coreutils-from-gnu`) and the `acl` package (`setfacl`); on macOS it needs the system's own
`/bin/ls`. The tests of the restore runbook's dump block run them.

## How it is built: agentic TDD

The [devflow](docs/workflow/index.md) Claude Code plugin drives the work:

1. **`/devflow:grill-me`**: a design-tree interview that settles every decision before any code exists.
2. **`/devflow:to-spec`**: synthesise those decisions into a PRD in `docs/specs/`.
3. **`/devflow:to-tickets`**: split the spec into tracer-bullet vertical slices in `issues/`.
4. **`/devflow:run`**: up to three tickets, one at a time, test-first, each gated, documented and
   reviewed; then the committed head is verified again (gate, build, E2E with screenshot
   review) and published as a pull request. A human reviews and merges; nothing is deployed
   from a run.

The executor used before devflow left `main`
([ADR 0028](docs/adr/0028-devflow-replaces-harness-v1.md)). Details: [`docs/workflow/`](docs/workflow/index.md).

## Repository layout

```text
apps/web/        Next.js app and tRPC API
apps/worker/     worker: admission, outbox relay, payment and notification consumers
apps/e2e/        Playwright end-to-end suite
packages/db/     Prisma schema, migrations and client factory
docs/            hierarchical architecture docs (system map → areas → ADRs)
issues/          local ticket tracker consumed by devflow
tooling/         verification scripts (clean build profile)
skills/          vendored code-review skill (Standards and Spec review)
```

## License

MIT. The vendored skill in `skills/` is © Matt Pocock, MIT ([`skills/UPSTREAM-LICENSE`](skills/UPSTREAM-LICENSE)).
