# 87: Mock mailbox

**What to build:** A development view of the emails the mock Notification service recorded: a
page and a data endpoint, off unless `MOCK_MAILBOX_ENABLED` is `true`. Enabling it requires
`MOCK_MAILBOX_SECRET` of at least 32 bytes, and `parseServerEnv` refuses to start with it enabled
under any `VERCEL_ENV` (production, preview, development). Disabled, page and endpoint answer 404;
enabled, both serve only with the secret, compared in constant time: the endpoint takes it in the
`x-mock-mailbox-key` header, and a person enters it once in a form that sets an httpOnly cookie.
It is not behind the admin login. The local stack enables it with its own secret; the deploy
configuration never does. Document it in the operations docs (local stack and deployment) and the
identity docs.
Spec: docs/specs/accounts-orders-and-event-search.md

**Blocked by:** 85, 86

**Status:** done

**Completed:** 2026-12-17 on devflow/run-202612170949-g87 (run 202612170949)

- [ ] With the switch off, the page and the endpoint answer 404, with or without a secret
- [ ] With the switch on, a request without the secret or with a wrong one is refused, and one with the right secret (header for the endpoint, cookie for the page) lists the recorded confirmation emails with their links
- [ ] `parseServerEnv` refuses an enabled mailbox under each `VERCEL_ENV` value and a secret shorter than 32 bytes, naming the offending field
- [ ] A test asserts that the deploy configuration does not enable the mailbox
- [ ] In the E2E run, a Playwright test registers a user and reads the confirmation link from the mailbox endpoint with the run's secret
