# 93: Account purchase end to end, and the Vercel check

**What to build:** One Playwright test walks the whole new path: as a guest, search for the event,
join its waiting room and get admitted, pick seats, press hold, register, confirm through the mock
mailbox while the sign-in flow keeps polling the queue, return to the event page still admitted,
hold, check out, and see the confirmed order under My orders and its seats under My tickets. The
deployment runbook gains a manual first-deploy check on Vercel: register, confirm, sign in and
sign out work (the argon2 native binary loads), and the mock mailbox answers 404.
Spec: docs/specs/accounts-orders-and-event-search.md

**Blocked by:** 82, 87, 88, 90, 91, 92

**Status:** ready-for-agent

- [ ] The E2E test finds the event through the search, queues as a guest and is admitted before any sign-in
- [ ] After registering and confirming through the mock mailbox it is still admitted on the event page and holds the selected seats without queueing again
- [ ] The order is confirmed and My orders and My tickets show it with one ticket code per seat
- [ ] `pnpm run verify:build` and `pnpm run verify:e2e` pass with the new test
