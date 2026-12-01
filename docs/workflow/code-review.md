# Code Review Focus

[← Workflow](index.md)

Project-specific guidance for every reviewer (the devflow `reviewer` agent, `/devflow:review`).
Reviewers find this file through `CLAUDE.md`. Severities follow the reviewer's definitions: only
`CRITICAL` and `HIGH` block, and a breach of a hard rule below is at least `HIGH`.

Authoritative context, in order: accepted [ADRs](../adr/index.md), the
[MVP spec](../specs/ticketarena-mvp.md), [`CLAUDE.md`](../../CLAUDE.md) conventions, the
[glossary](../glossary.md). A review never suggests contradicting an ADR; that needs a new ADR.

## Stack (review at these versions)

Node 24, TypeScript 6 strict, Next.js 16 App Router (`proxy.ts`, not `middleware.ts`), React 19,
tRPC v11, Prisma 7 with injected driver adapters, PostgreSQL 17, Redis 7, NATS JetStream, zod 4,
Vitest. Biome and `tsc` already enforce formatting, lint rules and types: do not re-report them.

## Hard rules (a breach is at least `HIGH`)

- **Lock order** ([ADR 0005](../adr/0005-postgres-seat-state-row-locks.md)): buyer advisory lock →
  hold → order → seats `ORDER BY id`. The clock is read **after** the locks are held. Seat state is
  decided in Postgres, never by Redis alone.
- **Outbox** ([ADR 0003](../adr/0003-transactional-outbox.md)): anything another service must
  learn about is written to that service schema's outbox in the **same transaction** as the state
  change. No direct publish from a business transaction.
- **Idempotency** ([ADR 0007](../adr/0007-three-layer-idempotency.md)): every consumer is idempotent
  via `processed_messages`; request idempotency keys are honoured; retries cannot double-book,
  double-charge or double-refund.
- **Payments** ([ADR 0006](../adr/0006-booking-saga-payment-ledger.md)): the `order_payments`
  ledger records captured payments only; confirming an order and inserting its `APPLIED` ledger
  row are one transaction; a late or duplicate payment is always refunded, never dropped.
- **Delivery** ([ADR 0011](../adr/0011-delivery-retry-dlq-recovery.md)): ack only after the
  handler's transaction commits; the DLQ gate runs before the handler; recovery may replay but
  never skip an unprocessed message.
- **Schemas** ([ADR 0009](../adr/0009-per-service-schemas.md)): a service touches only its own
  schema.
- **Admission** ([ADR 0008](../adr/0008-waiting-room-admission.md)): the admission token gates
  `holdSeats` only.
- **Boundaries** (`CLAUDE.md`): packages never read `process.env`; apps validate config and all
  external input with zod at the boundary and inject dependencies.
- **Tests** ([ADR 0010](../adr/0010-real-infrastructure-tests.md)): integration tests run on real
  Postgres, Redis and NATS; mocks only at system boundaries (network, time, randomness), never our
  own modules; concurrency claims need a test that actually races.

## Verification and E2E

- A change to a buyer-visible flow (events, queue, seat map, hold, checkout, order status) keeps
  [`apps/e2e`](../../apps/e2e/tests/purchase.spec.ts) true: a flow the suite covers that changes
  without the suite following it is a Spec finding.
- The verification itself is protected: `protected` in
  [`.devflow/config.json`](../../.devflow/config.json) lists every script field, wrapper and
  config the gate, the final checks and CI run (`package.json#scripts.*` fields such as
  `verify:gate` and every workspace's `test`, `tooling/**`, `apps/e2e/run.mjs` and its modules,
  `apps/e2e/playwright.config.ts`, `apps/e2e/tests/support.ts` and `problems.ts`, `turbo.json`,
  the vitest configs, `docker-compose.yml`, the CI workflows, `biome.json`,
  `tsconfig.base.json` and this file). devflow refuses a run whose tree differs from its trusted
  base in any of them (exit 3); `tooling/protected-coverage.test.mjs` fails when a new
  entrypoint is not listed. A product ticket never edits them; the specs in `apps/e2e/tests/`
  may change with the flow they test.
- A change that needs an application setting at build time breaks `verify:build`: configuration
  is validated lazily at the boundary, never at import.
- Screenshots are judged by the visual reviewer from the verified run artifacts, not from
  descriptions.

## Technical debt

[`docs/technical-debt.md`](../technical-debt.md) is a frozen record from the harness-v1 era. A
change is not required to resolve its entries, and an existing entry is never a finding against a
ticket that did not cause it. Only a change that makes a recorded problem worse is rated, by its
real impact.

## Scope

The MVP spec is deliberately small. Extra architecture, features or configurability beyond the
ticket is scope creep (Spec axis). Known limitations belong in docs, not in speculative code.
