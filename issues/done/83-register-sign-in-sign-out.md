# 83: Register, sign in, sign out

**What to build:** A visitor registers with email and password and is signed in at once
(unconfirmed); a user signs in and signs out. Identity becomes a service with its own `identity`
schema (ADR 0009) holding users (normalized unique email, argon2id hash through `@node-rs/argon2`,
nullable `emailVerifiedAt`) and sessions (only the SHA-256 hash of a random token stored, 30-day
absolute expiry, revocation time). The `ta_auth` cookie (httpOnly, Secure, SameSite=Lax) carries
the session token and is issued fresh on every sign-in, revoking the session this browser
presented before; `ta_session` stays the device identity and never authenticates on its own.
`IdentityService.resolve` returns `{ kind: "user", sessionId, userId, email, emailVerified }` for a
live session and a guest otherwise. Passwords are 12 to 128 characters; a registration with an
already registered email is refused as such (the accepted enumeration trade-off); a failed sign-in
answers `INVALID_CREDENTIALS` uniformly. Passwords, tokens and hashes never reach the logs. The
header shows sign-in / register or the signed-in user with sign-out; both pages exist in `en` and
`hu`. A test asserts the production build's file tracing contains the `@node-rs/argon2`
linux-x64-gnu binary. Record the authentication decision (own database sessions, argon2id, the two
cookies, the rejected libraries) in a new ADR, amend the identity docs, glossary and log
redaction policy.
Spec: docs/specs/accounts-orders-and-event-search.md

**Blocked by:** None (can start immediately)

**Status:** done

**Completed:** 2026-12-13 on devflow/run-202612131218-g83 (run 202612131218)

- [ ] Registering sets a new `ta_auth` cookie with the decided attributes and `session.whoami` reports the user as unconfirmed; a second registration with the same email in any case or spacing is refused as taken
- [ ] Signing in with the right password issues a `ta_auth` different from any earlier one and revokes the session this browser presented; a wrong email or password answers `INVALID_CREDENTIALS` identically
- [ ] A request with a valid `ta_session` and no, an unknown, an expired or a revoked `ta_auth` resolves to a guest
- [ ] After sign-out the signed-out `ta_auth` is never accepted again, while the same user's other sessions keep working
- [ ] The production build's file tracing contains the `@node-rs/argon2` linux-x64-gnu binary, and no password or token appears in a log line of the account procedures
