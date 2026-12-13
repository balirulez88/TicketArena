# 86: E2E runner passes the mock mailbox settings

**What to build:** The isolated E2E run enables the mock mailbox for its web app and gives the
Playwright tests the secret to read it. The E2E runner is a protected file, so a person makes this
change. In the environment the runner builds for the web app, the worker and Playwright, add
`MOCK_MAILBOX_ENABLED` with the text value `true`, and `MOCK_MAILBOX_SECRET` as a throwaway value
for this run only, made exactly like the runner's existing throwaway secrets: 32 random bytes
rendered as hexadecimal text. It is a string environment value, new on every run and never written
to a file. The tests read it from their environment and send it in the `x-mock-mailbox-key`
header. Until ticket 87 the web app ignores both values, so the change is safe on its own.
Spec: docs/specs/accounts-orders-and-event-search.md

**Blocked by:** None (can start immediately)

**Owns:** apps/e2e/run.mjs

**Shared:** None

**Status:** done

**Completed:** 2026-12-13 on docs/accounts-orders-search-spec (by hand, protected file, PR #42)

- [x] In an E2E run, the web app's and the Playwright process's environments contain `MOCK_MAILBOX_ENABLED` equal to `true` and a `MOCK_MAILBOX_SECRET` of 64 hexadecimal characters
- [x] Two E2E runs get different `MOCK_MAILBOX_SECRET` values
- [x] `pnpm run verify:e2e` stays green
