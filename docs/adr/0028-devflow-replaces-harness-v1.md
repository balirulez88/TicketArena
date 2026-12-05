# 0028: devflow replaces harness v1, whose code leaves `main`

- **Status:** Accepted
- **Date:** 2026-12-05
- **Supersedes:** [0014](0014-sandbox-trust-boundary.md), [0015](0015-review-and-verification-isolation.md),
  [0017](0017-opt-in-lead-driver.md), [0018](0018-host-side-replay-of-a-rejected-candidate.md),
  [0019](0019-readiness-checks-for-the-lead-driver.md), [0021](0021-rejected-work-is-not-published-by-default.md),
  [0023](0023-quarantine-replay-namespaces-and-recovery-holds.md); what is left of
  [0016](0016-risk-based-debt-gate.md) and [0020](0020-global-fail-closed-debt-hold.md); and the
  line of [0024](0024-frozen-debt-register-check.md) that keeps `scripts/ralph-debt.mjs` in the tree

## Context

The devflow plugin drives all work on TicketArena (`CLAUDE.md`, `.devflow/config.json`).
Harness v1 (`ralph-loop.sh`, `scripts/ralph-*`, the Docker sandbox) has been frozen at the
`harness-v1` tag since then: nothing may extend or run it. Its code still sits on `main`, and it
still costs something:

- `.claude/settings.json` runs `scripts/ralph-preflight.mjs` after every Write, Edit and Bash
  call of every session, although the hook does nothing outside a harness run.
- `apps/control-center`, the harness dashboard, is a workspace package, so every devflow gate
  type-checks and tests it.
- Active instructions (`issues/README.md`, `CLAUDE.md`, `README.md`, `docs/workflow/index.md`)
  still describe Ralph as the executor that agents read.
- One real guarantee lives only in the harness self-tests: `scripts/vitest-cache.test.mjs`, the
  guard against the Windows `ENOTEMPTY` Vitest cache failure, runs in `test:harness`, which no
  gate runs.

The ADRs above decide how the harness works. Removing its code without saying so would leave
them describing a system that no longer exists.

## Decision

- devflow is the only executor of tickets. Harness v1 is removed from `main` in small pull
  requests; the `harness-v1` tag keeps its code and self-tests.
- The guarantee that devflow lacks only by accident moves into the gate first:
  the Vitest cache test runs in `test:tooling`.
- The superseded ADRs stay as the record of how the harness worked; their status names this ADR.
  Tickets in `issues/done/`, `docs/technical-debt.md` (frozen, [0024](0024-frozen-debt-register-check.md))
  and `docs/workflow/harness-v1.md` stay as history.

How each harness guarantee stands after the removal:

| Harness guarantee                                                  | With devflow                                                                                                                                        |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Quality gate                                                       | `verify:gate` per ticket, bound to the tree it judged; build and E2E on the final head; CI on the pull request's exact head                         |
| The gate's own files cannot change                                 | `protected` in `.devflow/config.json`, read from the base commit; `tooling/protected-coverage.test.mjs` checks that every gate entrypoint is listed |
| Independent review                                                 | two read-only reviewers (spec, security), a visual review of the E2E screenshots, and the human review of the pull request                          |
| Rejected work is not published (0021, 0023)                        | devflow pushes only the run's branch; a blocked ticket's branch stays local                                                                         |
| Debt gate (0016, 0020)                                             | already retired by [0024](0024-frozen-debt-register-check.md)                                                                                       |
| Subscription-only sessions                                         | `devflow launch` checks the claude.ai subscription and removes API settings                                                                         |
| Recovery                                                           | `devflow resume` reconciles the run with what is committed; integrations replay                                                                     |
| **Sandbox trust boundary (0014)**                                  | **not replaced**: a run works in the user's visible session under Claude Code's permission mode                                                     |
| **RED check and import preflight (0019, `ralph-red`)**             | **not replaced**: test-first is an instruction, not a mechanical check                                                                              |
| **Sensitive-data inspection before a push (`ralph-push-inspect`)** | **not replaced**: `publish` checks protected paths, not content                                                                                     |

The three guarantees marked _not replaced_ are stated here as facts, not accepted as dropped.
Whether each is given up or rebuilt in devflow is an open decision
([open decisions](../index.md#open-decisions)).

## Alternatives considered

- **Keep the frozen code on `main`:** the hook, the dashboard in the gate and the misleading
  instructions stay, and the Vitest cache guard stays outside the gate.
- **Delete the code without an ADR:** the accepted harness ADRs would contradict the repository,
  which `CLAUDE.md` forbids.

## Consequences

- Sessions no longer run a harness hook after every tool call, and the gate no longer builds and
  tests the harness dashboard.
- Running harness v1 again means checking out the `harness-v1` tag; nothing on `main` supports it.
- Until the open decision is taken, a devflow run has no sandbox, no mechanical RED check and no
  content inspection before its push. A human reviews every pull request before it is merged.
- The public `rejected/12-…` branch is unaffected; its removal stays a separate maintainer decision.
