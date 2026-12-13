# 84: Sign-in and registration rate limits

**What to build:** Sign-in and registration are throttled on the existing Redis rate limiter, and
fail closed like the admin login. Sign-in: 20 failures per IP per 15 minutes; per account, after
5 failures, one attempt per minute for that email from any IP until 15 minutes pass without a
failure (no hard lockout). Registration: 5 per IP per hour. A throttled request answers
`RATE_LIMITED` (tRPC `TOO_MANY_REQUESTS`), and the sign-in and registration pages show it in both
languages. While Redis is unavailable, sign-in and registration are refused, and existing sessions
(in Postgres) keep working. Update the identity docs.
Spec: docs/specs/accounts-orders-and-event-search.md

**Blocked by:** 83

**Status:** done

**Completed:** 2026-12-13 on devflow/run-202612131954-g84 (run 202612131954)

- [ ] The 21st failed sign-in from one IP within 15 minutes is `RATE_LIMITED`, even with the right password
- [ ] After 5 failures for one email, a further attempt within the minute is `RATE_LIMITED` from a different IP; once a minute has passed one attempt is allowed; after 15 minutes without a failure the throttle is gone
- [ ] The 6th registration from one IP within an hour is `RATE_LIMITED`
- [ ] While Redis is unavailable, sign-in and registration are refused, and a request with an existing valid `ta_auth` is still resolved as the user
