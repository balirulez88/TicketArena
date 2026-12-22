# 0032: Own database sessions, argon2id, and two cookies

- **Status:** Accepted; the line on who reads the `identity` schema amended by
  [ADR 0033](0033-identity-reset-intake-runs-in-the-worker.md)
- **Date:** 2026-12-13
- **Spec:** [Accounts, own orders and tickets, event search](../specs/accounts-orders-and-event-search.md)
- **Amends:** [ADR 0012](0012-identity-service-seam.md) (the `user` principal's shape)

## Context

Buyers were anonymous guest sessions (`ta_session`, ADR 0012). Accounts need registration,
sign-in on several devices, sign-out of one device, and later sign-out everywhere and password
reset, both of which must end sessions at once. The waiting room and admission already key on the
device's `ta_session` (ADR 0008), and signing in must not cost a buyer their place. Every service
owns its own schema (ADR 0009), and procedures get infrastructure through the tRPC context.

## Decision

- **Identity is a service with its own `identity` schema** (ADR 0009): `users` (normalized unique
  email, password hash, nullable `emailVerifiedAt`) and `user_sessions`. Only the web app's
  identity module reads them.
- **Sessions are our own, in Postgres.** A sign-in creates a random 256-bit token; the cookie
  carries it and the database stores only its SHA-256. A session has a 30-day absolute expiry
  (never extended by use) and a revocation time; a revoked or expired session authenticates
  nothing. A user may hold any number of live sessions.
- **Passwords are hashed with argon2id** through `@node-rs/argon2` (prebuilt native binaries, no
  node-gyp), at 19 MiB memory, 2 passes, 1 lane (OWASP's minimum); the parameters travel inside
  each hash. Passwords are 12 to 128 characters. A sign-in for an unknown email still spends one
  verification (against a fixed hash), so timing does not tell it from a wrong password, and both
  answer `INVALID_CREDENTIALS`. Registering an address that has an account answers `EMAIL_TAKEN`:
  the accepted account enumeration trade-off for a clearer sign-up.
- **Two cookies, one `Principal`.** `ta_session` stays the device identity (signed id, ADR 0012);
  it never authenticates on its own. `ta_auth` (httpOnly, Secure, SameSite=Lax, `Path=/`, max age
  of the session) carries the session token. Every sign-in, registration included, issues a fresh
  token and revokes the session the browser presented before, in the same transaction, so a
  token planted before sign-in is worthless (session fixation). Sign-out revokes the current
  session and clears the cookie; the user's other sessions keep working.
- `IdentityService.resolve` returns `{ kind: "guest", sessionId }` or
  `{ kind: "user", sessionId, userId, email, emailVerified }`; `sessionId` is always the device's.
  It reads the database only when the request carries a `ta_auth` cookie, so guest requests never
  need it.
- Passwords, tokens and hashes never reach a log line: the account procedures log ids only, and
  the log redaction policy also masks credential keys (`password`, `token`, `secret`, `hash`) and
  argon2 hashes in text.

## Alternatives considered

- **Auth.js:** its credentials provider allows only JWT sessions, which cannot be revoked on the
  server, so sign-out everywhere and password reset could not end a stolen session.
- **Better Auth:** brings its own tables, routes and cookie model, which conflict with the
  per-service schema (ADR 0009) and with resolving the principal in the tRPC context.
- **`crypto.scrypt`:** built into Node, but weaker than argon2id against GPU attacks at a
  comparable cost.
- **Signed stateless session cookies (like `ta_admin`):** cannot be revoked before they expire.
- **One cookie for device and account:** signing in would change the device identity the waiting
  room and admission key on, costing the buyer their queue position.

## Consequences

- Every request with a `ta_auth` cookie reads one indexed row (by token hash) to resolve the
  principal; a database outage fails signed-in requests while guests keep working.
- `@node-rs/argon2` is a native module: Vercel's functions need its linux-x64-gnu binary, which
  `next.config.ts` traces into the API route explicitly (`deploy-config.test.ts` pins it).
- Booking already keys on `BuyerKey = userId ?? sessionId` (ADR 0012), so a signed-in buyer's limit
  and ownership follow the account without changes to the booking core.
