# Architecture

[← System map](../index.md)

## Module boundaries

| Workspace               | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Depends on                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| `apps/web`              | Next.js App Router UI, the tRPC API and the seat map stream (the only public entry)                                                                                                                                                                                                                                                                                                                                                                                                                                | `db`, `booking`, `contracts`, `identity`, `waiting-room` |
| `packages/db`           | Prisma schema, migrations, client factory over the Neon adapter                                                                                                                                                                                                                                                                                                                                                                                                                                                    | (none)                                                   |
| `packages/contracts`    | Zod schemas for the event envelope and payloads (`seat.held`, `hold.released`, `hold.expired`, `order.placed`, `payment.succeeded`, `payment.failed`, `order.confirmed`, `order.cancelled`, `order.expired`); `Logger` port, id helpers                                                                                                                                                                                                                                                                            | (none)                                                   |
| `packages/booking`      | `BookingService`: `holdSeats` (1–6 seats, buyer limit), `getHold`, `activeHold` (the session's live hold for an event, seats priced), `releaseHold`, `placeOrder`, `getOrder`, `sweepExpired` (sweeper step: holds, then overdue orders), `reconcileRefunds` / `retryRefund` / `refundPendingAgeMax` (refund reconciler, `refund-reconciler.ts`); payment saga handler over the pure `decide` matrix (confirms, or cancels on a final failure); `BookingMetrics` and `SagaMetrics` ports, Redis adapter and reader | `contracts`, `db`                                        |
| `packages/waiting-room` | `QueueService` (`join`, `status`, `leave`), `QueueStore` port with a node-redis adapter (atomic Lua scripts, prefixed keys), `AdmissionPolicy` (schedule). See [waiting-room](waiting-room.md)                                                                                                                                                                                                                                                                                                                     | (none)                                                   |
| `packages/messaging`    | `MessageBus` port, JetStream adapter (the only `@nats-io/*` importer), outbox relay, consumer runner                                                                                                                                                                                                                                                                                                                                                                                                               | `db`                                                     |
| `packages/identity`     | The Identity service's code the web app and the worker share: `normalizeEmail`, token creation and hashing, `lockUser`, and `issueRequestedResetLink` (the background step of a password reset request: the token and the mail's event in the caller's transaction)                                                                                                                                                                                                                                                | `contracts`, `db`                                        |
| `apps/worker`           | Long-running worker: validates env, ensures the topology, runs the relay, the sweeper, the refund reconciler and consumer runners, serves `/health`; hosts the mock Payment and Notification modules and the Identity reset link step                                                                                                                                                                                                                                                                              | `db`, `booking`, `identity`, `messaging`                 |

New modules are added when a slice needs them, not speculatively.

## Conventions that shape the code

- **Dependency direction:** `apps/*` → `packages/*`, never the reverse. Packages must not read
  `process.env`; configuration is validated at the app boundary (`parseServerEnv`) and injected.
- **tRPC context as the composition root:** infrastructure (clock, db, redis, outbox) enters
  procedures through `TRPCContext`. Procedures never import a client directly, which keeps them
  testable through `createCaller` with fakes at system boundaries only. Booking procedures get
  their service from `bookingServiceFor(ctx)`; `composeBooking` and `connectBooking` turn one
  `BookingTimeouts` value into a `BookingRuntime` (client plus those timeouts). `lazyBooking`
  wraps that in a `LazyBookingRuntime` that builds the client on the first `db()` call, and
  `createTRPCContextFactory(runtime)` sets both `ctx.db()` and the required `ctx.bookingTimeouts`
  from it, so `DATABASE_URL` is read only by procedures that use the database: `health.check`
  and `session.whoami` work without it, and a database procedure fails naming it (see
  [database](../database/index.md#transaction-timeouts-retries-and-booking_busy)).
- **Deep modules, narrow interfaces:** each module exposes a small surface (e.g.
  `join/status/leave` for the waiting room) and hides its storage layout.
- **Packages ship TypeScript source** (`exports` → `src/index.ts`); there is no package build
  step. Turborepo caches `typecheck`, `test`, `build` and `db:generate`.
- **Errors:** validate at boundaries (zod), fail fast with actionable messages, and surface
  domain failures as typed tRPC errors rather than thrown strings. A router maps a domain error
  to a `TRPCError` with the domain error as its `cause`; the error formatter in `server/trpc.ts`
  then adds `data.domainCode` (and, for `SEAT_UNAVAILABLE`, `data.seatIds`) via
  `domainErrorData` (`server/domain-error-data.ts`), so the client tells refusals that share a
  tRPC code apart without reading the message. Codes exposed: `SEAT_UNAVAILABLE`,
  `LIMIT_EXCEEDED`, `BOOKING_BUSY`, `INVALID_SEAT_SELECTION`, `NOT_ON_SALE`, `NOT_FOUND` (a hold),
  `HOLD_EXPIRED`, `HOLD_NOT_ACTIVE`, `HOLD_SEAT_SET_MISSING`, `MIXED_CURRENCY`,
  `IDEMPOTENCY_KEY_REUSED`, the admin reset's `RESET_BLOCKED` and `NOT_DEMO_EVENT`, and the
  account procedures' `EMAIL_TAKEN` and `INVALID_CREDENTIALS`; the client
  sees `domainCode` as that union, inferred from `AppRouter`. Any other error (a missing
  admission, input validation, an infrastructure cause, or a domain error no router mapped, which
  is an `INTERNAL_SERVER_ERROR`) has no `domainCode`. `data` is only `code`, `httpStatus`, `path`
  and those two fields: tRPC's development `stack` is never sent; the route's `onError` logs it.

## Request path today

`Browser → proxy.ts (guards /admin, ensures ta_session, routes the locale of public pages) → TRPCReactProvider (httpBatchLink, superjson) → /api/trpc/[trpc] → createTRPCContext (isAdmin, and the Principal from `ta_session`and`ta_auth`on demand; attaches`db`and`authCookie`) → appRouter → procedure(ctx)`

## Identity

Decisions: [ADR 0012](../adr/0012-identity-service-seam.md) (the seam) and
[ADR 0032](../adr/0032-own-database-sessions-and-argon2id.md) (accounts, sessions, two cookies).
Code: `apps/web/src/server/identity/`, and `packages/identity` for what the web app and the
worker share (token creation and hashing, `normalizeEmail`, `lockUser`, and
`issueRequestedResetLink`, the background step of a reset request; no `process.env`). Tables: the
`identity` schema ([database](../database/index.md#identity-schema)).

- **Session cookie:** `apps/web/src/proxy.ts` (Next.js 16 `proxy.ts`) issues `ta_session` on first
  visit: a random 128-bit id plus its HMAC-SHA256 under `SESSION_SECRET`; `httpOnly`, `Secure`,
  `SameSite=Lax`, 7 days. A cookie whose signature fails is replaced, never trusted or repaired.
  Signing uses Web Crypto so the proxy and route handlers share one implementation. When the
  proxy issues a cookie it also forwards it on the downstream request, so the first request
  resolves the same session the browser receives.
- **`IdentityService.resolve(cookies)`** returns a `Principal` and never throws for a guest. With
  no trusted `ta_session` it uses an ephemeral session id; the proxy is what persists a fresh one.
  `ta_session` is the **device identity** and never authenticates on its own: the principal is a
  `user` (`{ kind: "user", sessionId, userId, email, emailVerified }`, `sessionId` still the
  device's) only when the request's `ta_auth` cookie names a live user session; no, an unknown, a
  malformed, an expired or a revoked `ta_auth` resolves to a guest. The database is read only when
  a `ta_auth` cookie is present (one lookup by token hash), so guest requests never need it.
- **Accounts** (`identity/accounts.ts`, `identity/password.ts`, `identity/user-sessions.ts`;
  router `account`): `account.register({ email, password })` creates an unconfirmed user and signs
  it in; `account.signIn({ email, password })`; `account.signOut()`. Emails are stored trimmed and
  lower-cased; registration validates the address and a password of 12 to 128 characters
  (`BAD_REQUEST` naming the field) and refuses a known address with `CONFLICT` /
  `EMAIL_TAKEN` (accepted enumeration trade-off). A wrong password and an unknown email both
  answer `UNAUTHORIZED` / `INVALID_CREDENTIALS` with the same message, and an unknown email still
  spends one argon2 verification. Passwords are hashed with argon2id (`@node-rs/argon2`, 19 MiB,
  2 passes). Every sign-in, registration included, creates a new session (random 256-bit token,
  only its SHA-256 stored, expiry 30 days after sign-in, never extended) and revokes the session
  this browser presented in the same transaction, so a planted token is worthless. Sign-out
  revokes the presented session (a missing or ended one is a no-op) and clears the cookie; the
  user's other sessions keep working. Procedures reach the cookie only through `ctx.authCookie`
  (`presented`, `issue`, `clear`); the token never appears in a response body.
- **Sign-in and registration rate limits** (`identity/account-limits.ts`, `ctx.accountLimits`):
  on the shared Upstash store, one atomic Lua script per step, decided by the app clock
  (`ctx.now`; key expiry only collects ended windows). Only these ticket 84 limits use the app
  clock; the password reset limits below use Redis's. Sign-in: an address that failed 20 times in
  a 15-minute window (fixed, from its first failure) is refused, even with the right password;
  after 5 failures for one email, one attempt per minute for that email from any address, until
  15 minutes pass without a failure (no hard lockout). Registration: 5 per address per hour
  (fixed window; a taken email counts). The check runs before the password is verified or hashed;
  only `INVALID_CREDENTIALS` is counted as a failure. So that concurrent attempts cannot all pass
  the check before any is counted, the sign-in check also reserves the attempt in the same script
  (a sorted set per address and per email, scored by the app clock) and counts failures plus open
  reservations against each limit. Once an email is throttled, an attempt takes its one spacing
  slot, and so does the attempt that reaches the threshold. After the password check the attempt
  becomes a failure, succeeds (its reservations end, a spacing slot it took stays used), or is
  released (an error before a verdict, which also hands back a spacing slot it took). A
  reservation expires after `SIGN_IN_RESERVATION_MS` (30 s), whether the request died or still
  runs; an attempt that settles after that gets no verdict (`SERVICE_UNAVAILABLE`), so a slow
  database cannot let more guesses be answered than the limits allow. The reservation's end is the
  sign-in's deadline: the session rotation checks it as its transaction's last step and rolls back
  when late, so a lapsed right password neither revokes the presented `ta_auth` nor issues one.
  A lapsed attempt counts as a failure whatever its password, so the limits' next refusal and its
  `retryAfterMs` do not tell a right password from a wrong one either. A refusal is `TOO_MANY_REQUESTS` /
  `RATE_LIMITED` with `retryAfterMs`; the forms show it in both languages. The address is the
  catalog limit's trusted one (`x-vercel-forwarded-for`, only on Vercel); without it every client
  shares one `unknown` bucket. Keys hold SHA-256 digests, never an address or an email. **Fail
  closed**, like the admin login: when the store is unreachable or not configured, sign-in and
  registration answer `SERVICE_UNAVAILABLE` (logged), while existing sessions, which live in
  Postgres, keep resolving.
- **Email confirmation** (`identity/email-confirmation.ts`, `identity/confirmation-resend-limit.ts`):
  registration takes an optional `locale` (`en` default) and, in its transaction, issues a
  confirmation token (random 256-bit, only its SHA-256 in `identity.email_verification_tokens`,
  single-use, valid 24 hours) and writes `user.verification_requested` (`userId`, `email`, `link`)
  to the identity outbox. The link is site-relative, `/<locale>/confirm-email?token=<token>`: the app
  has no configured public origin, and one taken from the request's Host header could be forged into
  the mail. `account.confirmEmail({ token })` (no sign-in needed: the link may open in any browser)
  redeems it with one conditional UPDATE in the same transaction as setting `emailVerifiedAt`; an
  unknown, malformed, expired, used or replaced token answers `BAD_REQUEST` / `TOKEN_INVALID`, and of
  concurrent redemptions of one token exactly one succeeds. Confirmation and resend take their locks
  in one order, the user row first and then the tokens (confirmation finds the token's user without
  a lock), so an overlapping pair queues instead of deadlocking. `account.resendConfirmation({ locale })`
  needs a user (`UNAUTHORIZED` / `AUTH_REQUIRED`); for a confirmed user it is a successful no-op
  (`{ sent: false }`, checked before the limit, so it uses none). Otherwise it takes the resend limit
  (`ctx.confirmationResendLimit`: 1 per 60 s and 5 per 24 h per user, two fixed windows in the
  Upstash store; the day window counts only resends the minute window admitted), then locks the user
  row, invalidates every earlier unused token and issues a new one (`{ sent: true }`). Past the limit
  it is `TOO_MANY_REQUESTS` / `RATE_LIMITED` with `retryAfterMs`; the limit **fails closed** like the
  admin login: an unconfigured or unreachable store refuses the resend with `SERVICE_UNAVAILABLE`
  while signed-in requests keep working. Tokens, their hashes and links are never logged.
- **Password reset, password change, sign-out everywhere** (`identity/password-reset.ts`,
  `AccountService.signOutEverywhere`; ticket 88). `account.requestPasswordReset({ email, locale })`
  (no sign-in) first takes the reset request limit (`ctx.accountLimits.beforeResetRequest`: 3 per
  normalized email and 10 per client address within any 60 minutes: a sliding log per key, a
  sorted set of request times trimmed to the window, both keys checked and recorded in one Lua
  script, so a request either key refuses is recorded in neither; keys hold SHA-256 digests; the
  same trusted address and shared `unknown` bucket as sign-in). It counts an unknown email like a
  known one. Past the limit it is `TOO_MANY_REQUESTS` / `RATE_LIMITED` with `retryAfterMs`; an
  unreachable or unconfigured store refuses it with `SERVICE_UNAVAILABLE` and no domain code (fail
  closed). **The reset limits run on Redis's clock:** the sliding-log script reads `TIME` once per
  call and scores and ages every key of that call by it, so every web instance counts in one
  window and an instance whose clock is off can neither shorten a window nor let a request outlive
  it; the web app's clock is not passed in. The window lengths are the limits' config
  (`windowsMs`, production `RESET_REQUEST_WINDOW_MS` and `PASSWORD_RESET_WINDOW_MS`), injectable
  only so a test can wait a short one out in real time, since a test cannot move Redis's clock.
  The ticket 84 sign-in and registration limits keep the app clock.
  **Asynchronous, durable intake:** a request the limits let through does the same for every
  address, known, unknown or malformed: in one short transaction it takes the address lock
  (`pg_advisory_xact_lock` on `hashtextextended('account_email:' || email, 0)`, the normalized
  address), takes its place in `identity.account_event_seq` (`nextval`, `nextResetRequestSeq`) and
  inserts `user.password_reset_request_received` (`{ email, locale, requestSeq }`, the email
  normalized; aggregate `password_reset_request`) into the identity outbox, then answers (`null`). The request path never reads the account, so neither the answer nor its timing tells
  an existing account from an unknown one, and a later failure of the background step cannot
  change an answer already given. The identity relay publishes the event, and the worker's identity
  consumer `identity-password-reset-request` (identity `processed_messages`, ADR 0007 and ADR 0009;
  retries, DLQ and recovery as every consumer's) runs `issueRequestedResetLink` in its
  transaction. **One transaction decides each request, once** (ADR 0033): it claims the request
  (`pg_advisory_xact_lock` on a key derived from its event id), reads the request's row in
  `identity.password_reset_request_decisions` and, when there is one, writes nothing more; only
  then does it look the address up, take the user row lock and write exactly one decision row:
  `issued`, `no_account`, `password_changed` or `expired`. Concurrent deliveries of one request
  under different message ids wait on the claim and then find the decision, and the row's primary
  key admits one decision even so. **It decides the request as of when it was made**, by one
  sequence, never by timestamps: a registration takes `users.createdSeq`, and every reset and
  change takes `users.passwordChangedSeq` in the transaction that writes the hash (null since
  registration), from the same `identity.account_event_seq`, each under the **address lock** in
  shared mode (`pg_advisory_xact_lock_shared`, `nextAccountChangeSeq`) taken as their last lock (lock
  order: user row, session row, address lock), so it is held until they commit. The intake's
  exclusive lock waits for every writer of the address in flight, so every change with a smaller
  place has committed before the request takes its place, and a writer that starts later waits and
  takes a larger one. A link only if `createdSeq < requestSeq` and `passwordChangedSeq` is null or
  `< requestSeq`, so a request and a change in the same millisecond, or in overlapping
  transactions, still have one order the consumer sees. **The 30 minutes run
  on Postgres's clock** (`postgresClock`, `clock_timestamp()`): the request's `occurredAt` (read
  at intake), the consumer's time (read after its locks) and the redemption's expiry checks, so
  clock skew between app instances, even of hours, neither lengthens nor shortens a link; the
  services take it as `databaseClock`, injectable only so a test can pin it. An `issued` request
  gets a reset token (random 256-bit, only its SHA-256 in `identity.password_reset_tokens`, its
  `id` the request's event id, single-use, `expiresAt` = `occurredAt` + 30 minutes, however late
  it was issued) and `user.password_reset_requested` (`userId`, `email`, site-relative link
  `/<locale>/reset-password?token=<token>`, caused by the request) in the identity outbox, in the
  transaction of its decision. **The decision is final per request:** at most one token and one
  mail per request, none once decided against, and never a link that a later reset or change, or
  a later registration of the address, would have ruled out. An `issued` request's token keeps its
  id and is kept as long as its user, after the retention job pruned the decision row 14 days on,
  so a request `outbox:republish` replays later still finds it and stays `issued`. An unknown address
  is kept only inside the event: in the outbox until the retention job deletes it 14 days after it
  was published, in the stream for its 7-day `max_age`, and, for a request that exhausts its
  retries or fails the consumer's schema gate, in the DLQ, which keeps the full envelope (the
  address included) for its 30-day `max_age`. The request's address is bounded to 254 characters
  after normalizing (lower-casing can lengthen it): a longer one is `BAD_REQUEST` naming `email`
  and records nothing, and `requestReset` checks the event against its contract before writing
  it, so no recorded request is dead-lettered as `schema_invalid`. An address Postgres `jsonb`
  cannot store (a NUL character or a lone UTF-16 surrogate, `isJsonbStorableText`) is recorded as
  the empty address, which no account has, so it answers and is handled exactly like an unknown
  one instead of failing the write. Earlier links stay usable until one is redeemed. The mail now arrives after two relay
  hops instead of one (a few hundred milliseconds more at the 250 ms poll).
  `account.resetPassword({ token, password })` (no sign-in; the new password 12 to 128
  characters) first takes the redemption limit (`ctx.accountLimits.beforePasswordReset`: 10 per
  client address within any 15 minutes, the same sliding log; `RATE_LIMITED` past it,
  `SERVICE_UNAVAILABLE` without a domain code when the store cannot answer, and then nothing else
  runs), then looks for a usable token (by its SHA-256: unused, not invalidated, unexpired) without
  a lock and answers `TOKEN_INVALID` when there is none, so a made-up, used or expired token costs
  no argon2 hash; only then is the password hashed, outside the transaction. The transaction locks
  the token's user row and redeems it with one conditional update (unused, not invalidated,
  unexpired, on Postgres's clock read after the lock); the same transaction invalidates every other
  unused reset token of the user, sets the password and revokes every session of the user. The
  response clears the browser's `ta_auth` only when the browser was signed in to that user; a
  browser signed in to another account keeps its cookie. An unknown, malformed, expired, used or
  invalidated token (a confirmation token included) is `BAD_REQUEST` / `TOKEN_INVALID`.
  `account.changePassword({ currentPassword, newPassword })` needs a user (`UNAUTHORIZED` /
  `AUTH_REQUIRED`). The current password is checked as a sign-in of the user's email is: the
  sign-in limits (`beforeSignIn`, 20 failures per address per 15 minutes; after 5 failures of the
  email one attempt per minute) reserve the attempt before any argon2 runs, a wrong current
  password counts as a failed attempt, and the limits fail closed (`RATE_LIMITED`, or
  `SERVICE_UNAVAILABLE` without a domain code). A wrong current password is `FORBIDDEN` /
  `INVALID_CREDENTIALS` and changes nothing. With the right one the new password is hashed, still
  under the same reservation (the reservation's end is checked right after the current password's
  verification: a check that ends past it is refused as lapsed before the new password is ever
  hashed), then the transaction locks the user row, is refused as
  `INVALID_CREDENTIALS` if the hash it checked was replaced meanwhile (a reset or another change
  committed first), then locks the presented session's row, reads the app clock, and is refused as
  `AUTH_REQUIRED` if that session is no longer live at that time (a sign-out, a reset or a
  sign-out everywhere committed first, or it expired while the request waited); otherwise it
  revokes every other session of the user, invalidates every unused reset token and sets the new
  password, all stamped with that time; the current session and its cookie keep working. The
  reservation's end is the change's deadline, checked last inside the transaction as a sign-in's
  is: a change that would commit at or after it rolls back (no new password, no revocation, no
  invalidated link). A current password, right or wrong, whose check or commit outlived the
  reservation gets no verdict, and neither does any other refusal reached past it (a session that
  ended while the change waited is lapsed then, not `AUTH_REQUIRED`): it counts as a failed
  attempt, is logged as lapsed ("it outlived its sign-in reservation", not as a limiter outage) and
  is answered `SERVICE_UNAVAILABLE` without a domain code. The attempt is settled only once the
  transaction decided.
  `account.signOutEverywhere()` needs a user; it locks the user row, then the presented session's
  row, reads the app clock after both, and is `AUTH_REQUIRED` with nothing changed when that
  session ended (or expired) while it waited; otherwise it revokes every session of the user (this
  browser's included) at that time and clears the cookie.
  Every transaction that writes a user's password, sessions or tokens takes that user's row lock
  first, so they run one at a time per user (one shared helper, `lockUser` in `packages/identity`,
  which email confirmation, sign-in and the worker's reset link step use too); a plain sign-out
  finds the user its session belongs to and takes that lock too. The session row lock
  (`lockLiveSession`) also orders a change or a sign-out everywhere against a sign-in that rotates
  the same session out from another account's transaction, so neither ever commits from a session
  that ended first. A sign-in checks the password outside any lock, then, in its session
  transaction, takes the user row lock and is refused as `INVALID_CREDENTIALS` when the password
  hash is no longer the one it checked: a sign-in with the old password whose session would land
  after a reset or a change committed creates no session, and one that committed first is revoked
  by them. Of concurrent redemptions of one or of two links exactly one succeeds and the other is
  `TOKEN_INVALID`, and an earlier or leaked link never sets the password after a reset or a change.
  Passwords, emails, tokens, their hashes and links are never logged: the request logs its
  correlation id, the worker's step the user id or that no account matched.
- **Mock mailbox** (`server/mock-mailbox.ts`, ticket 87): a development view of the emails the
  mock Notification service recorded, like the live feed is an operator view of the outboxes. It
  lists the newest 100 `notification.notifications` rows of channel `EMAIL` (recipient, template,
  when recorded); a confirmation email (`email-verification`) or a reset email (`password-reset`) also shows its link, read from the
  identity outbox event the row came from (`sourceEventId`), since the Notification service records
  no body (`link: null` otherwise, or once retention removed the event). `GET /api/mock-mailbox`
  answers `{ emails: [{ id, to, template, link, recordedAt }] }` (`Cache-Control: no-store`) for
  the secret in the `x-mock-mailbox-key` header, `401` without it or with a wrong one. The page
  `/[locale]/mock-mailbox` shows a key form (`components/mock-mailbox/mock-mailbox.tsx`) that posts
  `key` and `locale` to `POST /api/mock-mailbox/unlock`, which answers 303 back to the page with a
  relative `Location` (Next.js builds `request.url` from the server's own address, e.g. 0.0.0.0 in
  the local stack, not the one the browser opened): with a `ta_mock_mailbox` cookie (`httpOnly`,
  `Secure`, `SameSite=Strict`, session) for the right key, or with `?error=invalid`. The cookie
  holds an HMAC of a fixed message under the secret (64 lowercase hex characters, its own schema),
  never the secret, so rotating the secret voids it. One **key format**, `mockMailboxKeySchema` in
  `server/env.ts`, holds for the configured secret, the header and the form: 32 to 256 visible
  ASCII characters (`!` to `~`), no whitespace, so every key the configuration accepts passes
  unchanged through a header (which trims whitespace and cannot carry most of Unicode) and the
  form alike; a key outside it is refused before any comparison. Key and cookie are checked in
  constant time (as HMACs through `subtle.verify`). Not behind the admin login, whose global
  1-per-10 s limit would throttle E2E. **Off** unless `MOCK_MAILBOX_ENABLED` is `true`. While off,
  the page answers HTTP 404 (its `notFound()`) and both routes answer 404, with or without the
  secret or cookie, and a leftover `MOCK_MAILBOX_SECRET` is not checked. Enabling it requires
  `MOCK_MAILBOX_SECRET` in the key format, and `parseServerEnv` / `parseMockMailboxEnv` refuse it
  whenever `VERCEL_ENV` or `VERCEL` is set (any value), naming the field; `instrumentation.ts`
  runs that check at start-up, and the Vercel build refuses it too
  (`src/deploy/mock-mailbox-build-check.ts`). It is on in the
  [local stack](../operations/local-stack.md), `.env.test` and the isolated E2E build (the
  runner's throwaway secret; `apps/e2e/tests/mock-mailbox.spec.ts` reads a new user's confirmation
  link from the endpoint, and `mock-mailbox-off.spec.ts` starts a second server of the build with
  the mailbox off and checks the page's HTTP 404), never in a deployment
  ([deployment](../operations/deployment.md#mock-mailbox)).
- **`ta_auth` cookie:** the session token, `Path=/; HttpOnly; Secure; SameSite=Lax`, `Max-Age` of
  the session's 30 days; cleared with `Max-Age=0`.
- **Pages:** `/[locale]/sign-in` and `/[locale]/register` (forms in
  `components/account/account-forms.tsx`; after success the cached queries are invalidated and the
  browser goes home). The header's account corner (`components/account/account-menu.tsx`) reads
  `session.whoami`: sign-in and registration links for a guest, the user's email and a sign-out
  button otherwise, plus a "Password and sessions" link to `/[locale]/account/security`
  (`AccountSecurity` in `components/account/password-forms.tsx`: the password change form and the
  sign-out-everywhere button, which then goes home as a guest; a guest is asked to sign in). The
  sign-in page links to `/[locale]/forgot-password` (`ForgotPasswordForm`: one answer whether or not
  the address has an account, a distinct rate-limited message). `/[locale]/reset-password?token=...`
  (`ResetPasswordForm`) spends the token only when the new password is submitted, never while
  rendering, so a mail scanner does not use it up; it then offers sign-in, and an unusable link
  offers a new one. `/[locale]/confirm-email?token=...` redeems the link's token in the browser
  once (`components/account/email-confirmation.tsx`, `ConfirmEmail`; not while rendering on the
  server, so a mail scanner fetching the URL does not spend it) and says whether the address is
  confirmed. Below the header, `ConfirmationReminder` asks a signed-in, unconfirmed user to confirm
  and offers "Send a new link" (in the page's language), with distinct sent and rate-limited
  messages; it disappears once `session.whoami` reports the address confirmed.
- **Context seam:** `createTRPCContext` gives the request an `identify()` that resolves the
  `Principal` at most once; `publicProcedure` (and so `admittedProcedure`) puts it on
  `ctx.principal`, while `catalogProcedure` and `adminProcedure` never resolve it, so a catalog
  query the limit refuses never reads the `ta_auth` session from the database.
  Procedures read `ctx.principal`, never cookies. `Principal` is a discriminated
  union (`guest` has no `userId`; `user` always has one). `buyerKey(principal)` is the `userId`
  for a user and the `sessionId` for a guest, so phase-2 authentication will not change booking procedures.
  The admission token cookie (`ta_adm_<eventId>`) is likewise read and written only behind
  `ctx.admissionTokens`, which hands out verified claims; `admittedProcedure` gates
  `booking.holdSeats` with it (see [waiting room](waiting-room.md#admission-token)).
- **Config:** `SESSION_SECRET` and `ADMISSION_SECRET` (each at least 32 bytes) are validated in
  `parseServerEnv`; the error names the field. `ADMISSION_SECRET` is read lazily
  (`parseAdmissionEnv`) only when an admission token is signed or verified. The proxy and `createTRPCContext` use `parseSessionEnv`, which validates only
  that variable, so an unrelated missing setting (e.g. the Redis token) cannot break page requests.
- **Metrics config:** `UPSTASH_REDIS_REST_URL` (https; plain http only to `localhost`, `127.0.0.1`
  or `[::1]`, so the token never crosses a network in clear text) and `UPSTASH_REDIS_REST_TOKEN` are read only
  by `parseMetricsEnv`, called from `ctx.metrics()` and `ctx.metricsReader()`
  (`apps/web/src/server/upstash-metrics.ts`), never by `createTRPCContext`. The first call builds a
  `fetch`-based Upstash REST client (`HINCRBY`, `HGETALL`, bearer token, timeout) behind
  `createRedisBookingMetrics` (or `createRedisBookingMetricsReader`) and caches the outcome per
  process. Missing or invalid values therefore fail only procedures that use metrics, with an error
  naming the variable; the failure is logged once through the app logger and later calls rethrow it
  without re-parsing. Health and session requests are unaffected. Same per-concern parsing as
  `parseSessionEnv` and `parseDatabaseEnv`.
  `booking.holdSeats` and `booking.placeOrder` resolve `ctx.metrics()` (through `optionalMetrics`)
  and hand it to the booking service; they are the only booking procedures that do, and with the
  metrics unconfigured they book uncounted instead of failing
  ([database](../database/index.md)). The lazy dependencies (`metrics`, `metricsReader`,
  `metricsReset`, `rateLimiter`, `catalogLimit`, `accountLimits`, `queueStore`,
  `confirmationResendLimit`) and the logger are one `ContextServices` per process
  (`createContextServices` over `process.env`); `createTRPCContextFactory(booking, services)` lets
  a test build the real context over its own environment.
- **Admin access** (`identity/admin-session.ts`, `identity/admin-login.ts`): separate from the
  Principal. `POST /api/admin/login` (form field `password`) compares the password with
  `ADMIN_PASSWORD` in constant time (both as HMACs through `subtle.verify`) and answers with a 303:
  to `/admin` with a `ta_admin` cookie, or back to `/admin/login?error=invalid`. The cookie value
  is `<expiry, epoch seconds>.<HMAC-SHA256 of "ta_admin:<expiry>" under SESSION_SECRET>`;
  `httpOnly`, `Secure`, `SameSite=Strict`, 8 hours. The purpose prefix keeps a guest signature from
  passing as an admin one; the expiry is signed, so the server enforces the lifetime. Rotating
  `SESSION_SECRET` logs out operators too; changing `ADMIN_PASSWORD` does not revoke issued cookies.
  `proxy.ts` redirects `/admin` and `/admin/*` (except `/admin/login`) to the login page without a
  valid cookie; `createTRPCContext` sets `ctx.isAdmin`, and `adminProcedure` rejects every admin
  procedure with `UNAUTHORIZED` unless it is `true`. `ADMIN_PASSWORD` (at least 12 characters) is validated in `parseServerEnv`, and by
  `parseAdminEnv` for the login route only, so it cannot break buyer requests.
- **Login rate limit:** every `POST /api/admin/login`, right or wrong, first takes the admin
  limiter for action `login` (`admin:rate:login`, the same global 1-per-10 s limiter as the demo
  actions, see [Admin API](#admin-api)); only an allowed attempt reads the form and compares the
  password. A refused attempt sets no cookie and redirects (303) to
  `/admin/login?error=rate-limited&retry=<seconds>` with a matching `Retry-After` header; the page
  shows the wait. A limiter that cannot be reached or configured fails closed: the attempt is
  logged and redirected to `/admin/login?error=unavailable`. **Accepted for the demo:** the limit
  is global, not per IP, so an attacker posting one guess every 10 s keeps the real operator's
  login waiting (they can still log in in a gap). Only the public catalog queries are limited per
  client address ([Catalog rate limit](#catalog-rate-limit)).
- **Logout:** `POST /api/admin/logout` (the "Log out" button on `/admin`, a plain form) expires
  the `ta_admin` cookie (`Max-Age=0`, same attributes) and redirects (303) to `/admin/login`; that
  browser then sends no admin cookie, so admin procedures answer `UNAUTHORIZED`. There is no
  server-side session store, so logout **cannot revoke a copied cookie**: a copy stays valid until
  its signed 8-hour expiry (only rotating `SESSION_SECRET` ends it sooner). Accepted for the demo.
- **Known limitation:** clearing cookies yields a new guest session, so per-session guest limits
  (e.g. the 6-ticket limit) can be bypassed by guests; a signed-in buyer's `BuyerKey` is the
  `userId`, the same on every device. Buying still works for guests until it requires a confirmed
  account (spec ticket 89).
- **API:** `session.whoami` returns the caller's principal.

## Admin API

`admin.snapshot` (`routers/admin.ts`, `adminProcedure`) returns, at `takenAt`: orders by status
and `pendingPayments` (orders in `PENDING_PAYMENT`; booking never reads the payment schema,
ADR 0009), and per event (all events, by `onSaleAt`) seats by stored status, `queueLength` and
`activeShoppers` (`QueueStore.counts`) and the counters (`hold_ok`, `seat_unavailable`,
`race_lost`, `booking_busy`, `deadlock_retry`, `limit_exceeded`, and the saga's
`late_delivery_refund`) read through `ctx.metricsReader()` (`createRedisBookingMetricsReader` over
the Upstash client's `HGETALL`). Counters are best-effort: when they cannot be read the event's
`metrics` is `null` and the rest is still returned. A `HELD` seat whose hold lapsed counts as held
until the sweeper expires it. `messageHealth.outboxLagMs` is each service outbox's (identity's included) oldest `PENDING`
age, read from Postgres (`admin/outbox-feed.ts`, `measureOutboxLags`); `messageHealth.delivery` is
the worker's `/health` `delivery` block (consumer lag, pending acks, redeliveries, DLQ size and
oldest age), read through `ctx.workerHealth()` (`worker-health.ts`: GET `WORKER_HEALTH_URL` with an
800 ms timeout, validated with zod), and `null` when the URL is unset, the worker cannot be read or
it reports `unavailable`; `refundPendingAgeMaxMs` is `BookingService.refundPendingAgeMax()`. The
figures are separate reads, not one transaction.

**Live feed.** `admin.feed({ cursor?, limit = 50 (1 to 200), correlationId? })` reads the union of
the four service outboxes (booking, payment, notification and identity; `readOutboxFeed`, one
indexed branch per table, ADR 0009) in
`(createdAt, id)` order, oldest first. Without a cursor it returns the newest `limit` entries; with
one, only the entries strictly after it. `nextCursor` is the last entry's `(createdAt, id)`, or the
input cursor when nothing new came (`null` for an empty log). Each entry carries `id`, `service`,
`eventType`, `aggregateType`, `aggregateId`, the envelope's `correlationId`, `status` (`PENDING`,
`PUBLISHED` or `FAILED`), `createdAt` and `publishedAt`, never the payload, which holds buyer
contact details. `correlationId` filters to one booking's saga; the dashboard groups by it in the
browser. A row stamped before the cursor but committed after a poll read past it is not shown:
`createdAt` is the writing transaction's start, and the feed is a view for people, not a delivery
log.

**Stuck refunds.** `admin.stuckRefunds({ limit = 100 (1 to 500) })` lists every open refund
obligation (`BookingService.openRefunds`: ledger rows and orphan obligations in `REFUND_REQUESTED`
or `MANUAL_REVIEW`), oldest first request first, each with `paymentId`, `orderId`, amount,
`status`, `refundAttempts`, both request times, `orphan` and `ageMs` (from the first request, as
`refund_pending_age_max`). `admin.retryRefund({ paymentId })` calls `BookingService.retryRefund`
(re-emit through the outbox from `MANUAL_REVIEW`, attempts back to 0, first request time kept); a
payment without an obligation (an `APPLIED` one included) is `NOT_FOUND`, an obligation in another
state `PRECONDITION_FAILED` with domain code `REFUND_NOT_IN_MANUAL_REVIEW`, both naming the payment.

**Dashboard.** `/admin` shows, below the per-event table, a message-health card (outbox lag per
service; the consumer table, its redeliveries column labelled "Redeliveries (current)" because it is
the broker's count of messages being redelivered now, not a running total; DLQ size and oldest age;
oldest open refund; a note when the NATS figures are unavailable), the stuck refunds (polled every
5 s, a "Retry refund" button on `MANUAL_REVIEW` rows only) and the live feed (polled every 1 s after
its cursor, the newest 300 entries kept in the
browser, a "Group by correlation id" toggle).

**Demo actions.** Both take no input: the server picks the one event flagged `demo` (anything but
exactly one is `PRECONDITION_FAILED`), so no request can aim them at a real event. Both are limited
to **1 per 10 s per action, globally** (not per session) by `ctx.rateLimiter()`
(`rate-limiter.ts`: `SET admin:rate:<action> 1 NX PX 10000` on the Upstash store, shared by every
instance; a refusal is `TOO_MANY_REQUESTS` naming the seconds to wait from `PTTL`). The limit is
taken first, so a refused call has no effect. The same limiter guards the admin login (action
`login`, see [Identity](#identity)).

- `admin.runRace`: picks the demo event's first `AVAILABLE` seat (none: `PRECONDITION_FAILED`,
  reset first) and has 100 synthetic sessions (fresh random session id = buyer key each) call
  `BookingService.holdSeats` on it concurrently, in-process, bypassing admission by design. Returns
  `buyers`, `successes`, `seatUnavailable`, `bookingBusy`, `otherErrors`, `durationMs` (injected
  clock) and the `winner` (`holdId`, `correlationId`). Only the winner writes an outbox event, its
  normal `seat.held`; that row is the race's entry for the live feed, found by the winner's
  `correlationId`. Counters go to `ctx.metrics()` when configured.
- `admin.resetDemo`: `BookingService.resetEvent(demoId)` (see
  [database](../database/index.md#demo-reset): frees every demo seat and deletes holds without an
  order, keeps every order, order line and ledger row; returns `holdsDeleted`, `ordersKept`,
  `seatsFreed`); `RESET_BLOCKED`/`NOT_DEMO_EVENT` become
  `PRECONDITION_FAILED`. After it commits, the demo event's booking counters
  (`ctx.metricsReset()`, `DEL` of the counter hash) and its waiting-room keys
  (`QueueStore.clearEvent`) are deleted. Postgres goes first because it is the authority; a Redis
  failure fails the call, and repeating it is harmless.

## Catalog API

Routers in `apps/web/src/server/routers/`: `events` (`list`, `get`) and `seats` (`map`), sharing
zod schemas in `catalog-schemas.ts`. They read through `ctx.db()`, a process-wide Prisma client
created on first call from `DATABASE_URL` and `DATABASE_DRIVER` (`neon`, the default, or `pg` for a local
Postgres; `parseDatabaseEnv` validates only these two and refuses a direct `*.neon.tech` host:
the web app must use the `-pooler` endpoint). A missing
event is a `NOT_FOUND` tRPC error. Integration tests run against real Postgres. See
[database](../database/index.md). `events.list` searches and filters the future events and pages
them by an opaque cursor (`event-search.ts`, `event-cursor.ts`; filters and paging in
[database](../database/index.md)). `events.get` and the unfiltered first page of `events.list`
read through the [catalog cache](catalog-cache.md) in Redis first and fall back to Postgres when
it fails.

### Catalog rate limit

`events.list`, `events.get` and `seats.map` use `catalogProcedure`, which lets one client address
make **600 of these queries per 60 s**, counted together across every server instance
([`catalog-rate-limit.ts`](../../apps/web/src/server/catalog-rate-limit.ts)). It is separate from
the admin limiter ([Admin API](#admin-api)), which is global per action.

- **Window:** fixed, starting with the client's first query. One Lua script on the Upstash store
  counts the query and sets the expiry (`catalog:rate:<address>`). Each query of a batched request
  counts.
- **Refusal:** `TOO_MANY_REQUESTS` before the input is parsed or the database is used, with the time
  left of the window as `retryAfterMs` in the error data. The event page keeps the last known seats
  and the hold controls. Refusals are not logged, so a flood of queries is not a flood of log lines.
- **Address:** only the `x-vercel-forwarded-for` header, only when `VERCEL` is `1`, and only when it
  is one valid IP address. Anywhere else a client could write that header, so the query passes
  uncounted ([what Vercel needs](../operations/deployment.md#one-time-setup-runbook)).
- **Outage:** the limiter fails open, unlike the admin one. A store that fails or does not answer
  within 1 s lets the query pass and logs a warning without the address; an invalid configuration is
  logged once per process.

### Seat map stream

`GET /api/seat-map/stream?eventId=<uuid>` sends an event's seat map as server-sent events
([ADR 0027](../adr/0027-live-seat-map-over-server-sent-events.md)). It shows what `seats.map`
returns, through the same query, database client and catalog limit (connecting counts as one
query). The event page of an admitted buyer is its client ([Live seat map](#web-ui)).

| Event        | Data                                           | When                                                                                  |
| ------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------- |
| `seat-map`   | the full seat map, plain JSON (no `superjson`) | first on every connection, then after each seat change; the first sets `retry: 1000`  |
| `keep-alive` | `{}`                                           | every 5 s, so a client can notice a silent connection; skipped for a client that lags |
- **Reader** ([`seat-map-feed.ts`](../../apps/web/src/server/seat-map-feed.ts)): one per event and
  server process, shared by all its viewers. Reads start at least 1 s apart and do not overlap
  (one exception under Failure), also when viewers leave and rejoin. A viewer who rejoins at once
  waits for the running or next read; no finished map is kept for it. The reads stop when the last
  viewer leaves.
- **Connection** ([`seat-map-stream.ts`](../../apps/web/src/server/seat-map-stream.ts)): a slow client
  gets only the latest map. The server closes the connection after 240 s, and the browser reconnects.
  One process holds at most 500 connections, because the catalog limit counts only attempts.
- **Failure:** a read that fails, or takes longer than 10 s, closes the event's connections and is
  logged once, also if it hangs first and fails later. While a hanging read has not settled, new
  connections for the event on that process get a 500. After 60 s it is given up: the next
  connection starts a new read, and the old one's late result is ignored. So at most one hanging
  query per event and minute can pile up on the database pool.
- **Refusals** come before the stream, as JSON `{ "error": … }`: 429 with `Retry-After` (not
  logged, before the database is used), 400 for a malformed event id, 404 for an unknown event, 503
  when the process holds all its connections (before the database is used), 500 for a failed read. A browser's `EventSource` does not reconnect by itself after any of them; the
  event page opens it again.

## Web UI

Code: `apps/web/src/app/` (routes) and `apps/web/src/components/` (client components).

- **Languages:** the public pages live under `app/[locale]/` and are served as `/en/...` and
  `/hu/...`; an unprefixed public path redirects (307) to the same path under `/en`, and `/admin`
  and `/api` stay outside the locale routing, in English. Their texts come from
  `apps/web/messages` (`en.json` and `hu.json` both complete, so `/hu` pages read in Hungarian),
  dates, times and prices are formatted with the page's locale (`lib/format.ts`; the amount and
  currency are the event's own, EUR stays EUR), and links between them use `Link` from
  `@/i18n/navigation`, which keeps the current locale. See
  [languages](languages.md) and [ADR 0029](../adr/0029-locale-prefixed-routes-with-next-intl.md).

- **Layout and theme:** the root layout renders `SiteShell` (`components/site/site-shell.tsx`)
  once around every page: a plain header that scrolls with the page (the TicketArena brand linking to the home page, an
  "Events" link, the language switch and the theme switch) and a footer; pages render only their own `<main>`. Dark mode is `next-themes`
  with the `class` strategy (`components/theme/`): `dark` on `<html>` switches the `.dark` tokens
  in `globals.css`. The theme switch is a "Theme" group of three toggle buttons (light, dark,
  system); the default is system, and a choice is kept in the browser's `localStorage` (key
  `theme`) and applied by next-themes' inline script before paint (`<html>` has
  `suppressHydrationWarning` for that reason). No button shows as pressed until hydration, as the
  server cannot know the choice. UI building blocks are hand-written shadcn/ui components in
  `components/ui` (`Button`/`buttonVariants`, `Card`, `Badge`, `Table`; no Radix).
- **Event card** (`components/events/event-card.tsx`): one `<article>` named by the event, with
  the event name as the link to its page, the venue, the event start (`EventStart`,
  `components/events/event-start.tsx`: "Starts …" in the venue's time zone with its abbreviation,
  [ADR 0031](../adr/0031-utc-storage-venue-local-time.md)) and the on-sale status (badge and on-sale
  date). The home page and the events list both use it.
- **Home page:** an intro, the "Featured events" section and the API status line. Featured
  events are chosen on the client from the first page of `events.list` (no catalog field): events on sale now (on
  the visitor's clock, most recently opened first), then upcoming ones by the next on-sale time,
  at most three. The section links to "All events" and says "No events yet." when there are none.
- **Pages:** `/[locale]/events` lists the future events as event cards (venue, start, on-sale date,
  on-sale status), 20 at a time with "Load more events" for the next page, under a search form
  (event or venue name, category, city, from/to dates, only events with free seats). The applied
  filters live in the URL query string (`?q=&category=&city=&from=&to=&availableOnly=true`): a
  search writes them there (`history.replaceState`), and a page opened on such a URL restores
  them, dropping any value `events.list` would refuse, so a shared URL shows the same results
  (`components/events/event-filters.ts`). Each card links to `/[locale]/events/[eventId]`, which shows the event (venue, start in the venue's time zone, on-sale status, a "Prices per section" table),
  the queue step and its seat map. `/admin/login` is a plain HTML form posting to
  `/api/admin/login` that shows the route's `error` (wrong password, the seconds to wait when
  rate-limited, or login unavailable); `/admin` (behind the proxy guard) shows the admin
  dashboard and a "Log out" form posting to `/api/admin/logout`.
  `/[locale]/orders/[orderId]` shows one order's status (owner only; another buyer's or a malformed id
  reads "Order not found."). Checkout is not its own route: it is the live hold on the event page.
- **Queue room** (`components/queue/queue-room.tsx`): a step on `/[locale]/events/[eventId]`, not its own
  route. `useQueueStatus` reads `queue.status` on load and polls it every 3 s (`QUEUE_POLL_MS`,
  also in a background tab) while the session is `QUEUED` or `ADMITTED`; a visitor who has not
  joined is not polled. "Join the queue" calls `queue.join`: `NOT_OPEN` shows when the queue
  opens; any other result re-reads `queue.status` at once, so an immediate admission
  (`ADMISSIBLE`, `ADMITTED`) gets its admission cookie minted before the buyer can hold. While
  `QUEUED` a "Queue room" region shows position and ETA; the first `ADMITTED` poll replaces it with
  an "It's your turn" status and turns on holding. `NOT_QUEUED` (never joined, left or reaped)
  shows the join button again.
- **Holding** (`components/hold/hold-controls.tsx`): under the seat map; the "Hold n seats"
  button shows only while admitted, but a live hold and a refusal stay on screen if the admission
  lapses (30 min, fixed) meanwhile. "Hold n seats" sends the selection to `booking.holdSeats`; on success the selection is
  emptied and the hold (the mutation's result) shows as a "Your hold" region: its seats, a
  `role="timer"` countdown to the server's `holdExpiresAt` measured on the visitor's clock (the
  server alone decides expiry), and "Release seats" (`booking.releaseHold`; a release refused with
  `HOLD_EXPIRED` drops the hold with the same "Your hold expired" alert). When the countdown
  reaches zero with no checkout in doubt, the hold is dropped from the page with a "Your hold
  expired" alert; nothing is sent, as the server already treats it as expired. A checkout in doubt
  at that moment is reconciled first (see Checkout). A failed background refresh of the seat map
  or the event keeps the last data and the hold controls on screen (with a "could not be
  refreshed" status), so the hold, the checkout and its key survive a transient error; only a
  first load without data shows the error instead. Refusals are told apart by
  `hold-failure.ts` from `error.data` alone, never the message: `domainCode` `SEAT_UNAVAILABLE`
  (listing `data.seatIds` by section, row and number), `LIMIT_EXCEEDED` (both are tRPC
  `CONFLICT`), `BOOKING_BUSY` and `NOT_ON_SALE`; tRPC `FORBIDDEN` (no domain code) asks the buyer
  to join the queue again (and re-reads `queue.status`). Each has its own
  `role="alert"` message. A reload (or a new tab) restores the hold: with no `holdSeats` result
  the page reads `booking.activeHold({ eventId })` once on mount and shows the hold it returns
  with the same countdown, release and checkout, so a live hold that still counts against the
  buyer limit is never hidden. The server decides liveness: a hold that expired (swept or not),
  was released or became an order while the page was closed comes back `null` and nothing is
  shown. A hold the page ends (release, expiry, order) is also cleared from that query's cache,
  so it never reappears.
- **Checkout** (`components/checkout/checkout-form.tsx`): a "Checkout" form inside the "Your hold"
  region, so the countdown, the release button and the heartbeat stay on while the buyer types.
  `checkoutFormSchema` (zod) trims and validates the email and an optional phone (7 to 15 digits,
  an optional leading `+`, spaces, hyphens and parentheses, at most 32 characters); an empty phone
  is left out of the contact. Field errors show under the input (`aria-invalid`,
  `aria-describedby`) and nothing is sent. A **checkout attempt** is the hold plus the contact it is
  submitted with: its `idempotencyKey` (`crypto.randomUUID()`) is made on the first submit and
  reused for every resubmission of the same contact, so a retry after a network error or lost
  response replays the server's order rather than placing another (ADR 0007). Changing the
  contact, or a new hold (which mounts a new form), starts a new attempt with a new key, so the UI
  itself never sends one key with two different requests. An attempt whose request is in flight
  or whose last answer was ambiguous (network failure or server error) is **unresolved**: at the
  hold's deadline it is replayed once with the same key instead of the hold being declared
  expired, because the server answers a replay with the order it already placed even after the
  hold expired. The order it returns replaces the hold; `HOLD_EXPIRED` ends it; another
  ambiguous answer keeps the form for a manual retry with the same key. Refusals are told apart by
  `checkout-failure.ts` from `data.domainCode` alone: `HOLD_EXPIRED` drops the hold with a "Your
  hold expired before your order was placed" alert; `IDEMPOTENCY_KEY_REUSED` says the checkout was already submitted with different
  details and discards the key, so the next submit is a new attempt; anything else, network
  failures included, asks to try again.
- **Order status** (`components/checkout/order-status.tsx`): once `placeOrder` succeeds the hold
  is dropped and an "Order status" region takes its place on the event page, with a link to
  `/[locale]/orders/[orderId]`, which renders the same component. It polls `booking.getOrder` every 2 s
  (`ORDER_POLL_MS`) while the order is `PENDING_PAYMENT` and stops at a final state (`CONFIRMED`,
  `CANCELLED`, `EXPIRED`) or a `NOT_FOUND`. It shows the outcome (pending with the payment
  deadline; confirmed with the contact email; cancelled because the payment failed; expired
  because no payment arrived by the deadline), the ticket count and total, and for a final order a
  "Refunds" note. `getOrder` exposes no payment or refund data, so the note states the system's
  guarantee for that state (an extra charge on a confirmed order, or any charge on a cancelled or
  expired one, is refunded automatically with an email when the refund starts and completes),
  not the progress of a particular refund. After an order the hold button does not return until
  the page is reloaded.
- **Heartbeat:** once admitted, `queue.status` polls every 3 s, through the hold and its checkout
  too, so the slot is never idle long enough to be reaped. The live seat map does not change this.
- **Live seat map** (`components/events/use-seat-map-stream.ts`): once admitted, the page opens the
  [seat map stream](#seat-map-stream) and writes each map into the `seats.map` cache entry, after
  cancelling any `seats.map` request still on its way, which may be older. The stream is **live** from
  the first valid map of a connection until anything goes wrong. While it is live, `seats.map` is not
  polled; it is read once after the buyer's own hold, release or order, so that shows at once. If that
  answer still differs from the stream's last map after 2 s, the next keep-alive restores that map. While
  it is not live (connecting, refused, lost, an invalid message, 15 s of silence), `seats.map` polls
  every 3 s and the last known seats stay on screen. The browser reconnects by itself after the
  server's planned close, usually before the first poll; any other failed connection is opened again
  after 10 s. A browser without `EventSource` only polls.
- **Admin dashboard** (`components/admin/admin-dashboard.tsx`): polls `admin.snapshot` every 1 s
  (`refetchInterval`, `SNAPSHOT_POLL_MS`) and shows pending payments, an "Orders by status" table
  and a "Seats, queue and metrics per event" table. Polling stops once a poll returns
  `UNAUTHORIZED`, and the page offers a link back to the login. A "Demo event" card has "Run race"
  and "Reset demo" buttons (`useMutation`); the result shows in a `role="status"` line ("Race
  result": successes, seat unavailable, booking busy, duration, winner's correlation id; "Reset
  result": seats freed, holds deleted, orders kept with their payments) and a failure, such as the rate
  limit, in a `role="alert"` line. The next poll shows the new seat state.
- **Server state:** components read `events.list`, `events.get`, `seats.map`, `queue.status`, `booking.getOrder` and `admin.snapshot` through TanStack
  Query (`useTRPC().….queryOptions`) under `TRPCReactProvider`; no server data is copied into
  client stores. The on-sale badge compares `onSaleAt` with the visitor's clock and is only a
  hint. The catalog has no performance date, so the date shown is the on-sale time.
- **Seat map** (`components/seat-map/seat-map.tsx`): drawn as the venue on the theme tokens, so
  light and dark need no extra rules. A stage marker sits above the sections; each section is a
  rounded block (a `fieldset` named "Section X") holding its rows (each a `fieldset` named "Row A"),
  and each row holds native `<button>`s drawn as seats and placed by seat number, so gaps stay
  visible. Each button's `aria-label` is "Section, row, seat, price, status" and `aria-pressed`
  reflects selection. Each seat carries `data-status` (`available`, `held`, `in-checkout`, `sold`)
  and `data-selected`; the `.seat` rules in `app/globals.css` key colour, opacity and a slight
  shrink of taken seats on them (held and in-checkout share a muted fill; sold is a dark fill
  crossed by a diagonal stroke, so it never reads as a hold; a selected seat keeps its look on
  hover), with a 250 ms CSS transition that is off under
  `prefers-reduced-motion`. A seat keeps its element when the seat map stream changes its status,
  so the change animates and focus stays put. Held, in-checkout and sold seats stay focusable with
  `aria-disabled`. Tab, Enter and Space work as for any button; arrow keys move focus to the
  neighbouring seat in the section. A `role="status"` line announces "n of 6 seats selected" and
  the limit, next to a legend list ("Seat legend": available, selected, held, sold; "held" covers
  in-checkout) whose swatches are static (`.seat-swatch`: no pointer, hover or transition).
- **Seat selection** (`components/seat-map/seat-selection.tsx`): a Zustand store created per
  `SeatSelectionProvider` (keyed by event, so it never leaks across events or server requests);
  `toggleSeat` adds only `AVAILABLE` seats, at most `MAX_SELECTED_SEATS` (6), and always allows
  deselecting; `clear` empties it once its seats are held. It is a UI rule only: the buyer limit is
  enforced by `holdSeats`. The provider wraps the queue step, seat map and hold controls.
- **shadcn/ui:** `components/ui/` holds the copied `Card`, `Badge` and `Table` sources (Badge
  without `asChild`).
- **Component tests** run in jsdom (`// @vitest-environment jsdom` per file) with Testing Library;
  the event, queue-and-hold and admin tests fake only `fetch` behind a real tRPC client (and the
  clock, with `vi.useFakeTimers({ shouldAdvanceTime: true })`, for the polls and the countdown).
  jsdom has no `EventSource`, so pages under test poll unless a test puts a fake one there;
  `components/events/seat-map-live.test.tsx` drives the drawn seat map through such a fake.

## Worker

Code: `apps/worker/src/`; decision: [ADR 0013](../adr/0013-deployment-topology.md). `startWorker` ensures
the JetStream topology first, binds the `/health` port (a port in use rejects naming the port, before anything has started), then starts one outbox **relay** per service outbox (booking, payment, notification, identity; each polls every 250 ms, batch of 100) and one
**consumer runner** per registered consumer, and the **sweeper** (`sweeper.ts`: calls
`BookingService.sweepExpired()`, which expires holds and then overdue orders, at start and then 15 s after each sweep ends, `SWEEP_INTERVAL_MS`; a
failed sweep is logged and retried next time; `stop()` cancels the wait at once), the **refund reconciler** (`BookingService.reconcileRefunds()` at start and then 5 min after each pass ends, `RECONCILE_INTERVAL_MS`, on `periodic-loop.ts`; see [database](../database/index.md#refund-reconciler)), the waiting-room **admission ticker** (every 1 s, `ADMIT_INTERVAL_MS`) and **slot reaper** (every 15 s, `REAP_INTERVAL_MS`) in `admission.ts` on the generic `periodic-loop.ts` (same run-then-wait, log-and-retry, prompt-stop behaviour), each a pass over every event (see [waiting room](waiting-room.md#admission-and-slots)), and serves `GET /health` (`{ status: "ok", redis: "ok" | "unavailable" }`, Redis probed with a bounded `PING`, plus the outbox `FAILED` metrics and the broker's delivery figures, see [messaging](../messaging/index.md)). Redis is never awaited at start: its client (`redis.ts`, `createWorkerRedis`) connects on first use with bounded connects and commands, so an outage pauses only the ticker and reaper ([waiting room](waiting-room.md#redis-outage)). Configuration is validated once in
`parseWorkerEnv` (`DATABASE_URL`, `NATS_URL`, `REDIS_URL`, `REDIS_CONNECT_TIMEOUT_MS` default 2000, `REDIS_COMMAND_TIMEOUT_MS` default 1000, `PORT`, `ADMIT_RATE_PER_SECOND` default 10, `MAX_ACTIVE` default 100) and injected. Details: [messaging](../messaging/index.md).

**Start and stop** (`lifecycle.ts`, TD-034, TD-035). If any start step fails after a loop has
started (a consumer's subscribe rejects, say), `startWorker` stops everything already running and
closes the server before the error propagates; that cleanup draws on a `StopBudget`
(`createStopBudget`, default `DEFAULT_SHUTDOWN_DEADLINE_MS`), so a stop that never settles is logged by name
(`worker did not stop within ...`, `pending`) and the start error still propagates. `RunningWorker.components` lists the started parts
by name in stop order (health server, sweeper and refund reconciler, admission ticker and slot reaper, `relay:<service>`,
`consumer:<durable>`); each phase stops together, phases one after another. `main.ts` starts and
stops only through `startWorkerProcess` and `shutdownWorkerProcess`, with `process.exit` injected.
Prisma, Redis and the NATS connection are opened inside `startWorkerProcess`'s `start`, each
registered the moment it exists, so a failed start (the NATS connect included) is logged
(`worker failed to start`), what was opened is closed newest first, and the process exits 1. A
failed start has one budget whose clock starts at the first stop: `startWorker`'s cleanup and the
resource closes both spend from it, so the whole failed-start cleanup ends within 25 s; on SIGTERM or SIGINT every component and then the bus, Redis and Prisma are
stopped, a failing stop is logged with its component and the rest still close (exit 1), and the
whole shutdown is bounded by `DEFAULT_SHUTDOWN_DEADLINE_MS` (25 s, under Fly's 30 s
`kill_timeout`): at the deadline the components still stopping are logged and the process exits 1.
A relay tick cut off this way holds an uncommitted claim; Postgres rolls it back when the process
exits, so its rows stay `PENDING` for the next start.

## Logging and ids

- **Logger injection:** each app creates a `pino` logger at its boundary (`apps/web`
  `createTRPCContext`, `apps/worker` `main.ts`) and injects it (`TRPCContext.logger`,
  `WorkerOptions.logger`). Packages accept an optional `Logger` (the narrow port in
  `packages/contracts`, default `silentLogger`) and never create one from global state.
- **Ids on every line:** booking, the outbox relay and the consumer runner log through a child
  logger bound by `envelopeLogBindings` to `correlationId`, `causationId` and, when known,
  `holdId`, `orderId`, `paymentId`. A body that is not a valid envelope is logged without ids.
- **Causation:** a consumer handler writes follow-up events through `emit` (the third handler
  argument of the consumer runner). `emit` applies `causedBy(message)` itself: the
  `correlationId` is unchanged and `causationId` is the handled message's `id`; the outbox row
  commits in the handler's transaction and a non-envelope message cannot emit. Events from
  `holdSeats`/`releaseHold`/`placeOrder` start the chain with `causationId: null`.
- **Redaction:** buyer contact details (email and phone) and credentials (passwords, session
  tokens, secrets and their hashes) never reach a log line. Both app loggers
  (`createWebLogger`, `createWorkerLogger`) pass every serialized line through `redactLogLine`
  (`packages/contracts`, no pino dependency) in pino's `streamWrite` hook, so the rule covers
  child bindings, fields and a serialized error (message, stack, own properties, `cause`) before
  anything is written. Two rules apply at any depth: the value of a key matching `email`,
  `phone` or `recipient` (case-insensitive: `contactEmail`, `contact.phone`, a notification's
  `recipient`) becomes `[Redacted]`, and inside any string an email address or a run of 7 or more
  digits (optional leading `+` and `(`, separated by spaces, dots, dashes or parentheses) not
  touching a word character becomes `[Redacted]`. The value rule covers every format the checkout
  accepts: `booking.placeOrder` validates its contact with `buyerContactSchema`
  (`packages/contracts/src/buyer-contact.ts`: `z.email()`, and a phone of 7 to 15 digits in that
  shape), and a table test runs each accepted format through both. A phone that starts like an
  IPv4 address (four dot-separated groups of 1 to 3 digits) is refused at checkout, because the
  redactor keeps IPv4 addresses readable. Why both: errors are logged whole (`err`) because their name and stack are needed
  to debug, and a Prisma or validation error can embed the buyer's contact in its message (TD-048),
  which no key rule sees. The value rule over-redacts on purpose (a bare 7+ digit number or
  `YYYY-MM-DD` date in a message is lost); UUIDs, ISO timestamps, IP addresses and numeric fields
  survive, so correlation ids stay traceable (a decimal number of 7+ digits is lost too). tRPC
  procedure errors go to the same logger through `onProcedureError` (the API route's `onError`),
  never `console`. Code that logs a new contact
  field under another key name must extend `CONTACT_KEY` in `log-redaction.ts`.
  Credentials: the account procedures log ids only (`userId`), never a password, token or hash
  (`account.test.ts` scans every line of a register, refused registration, failed sign-in,
  sign-in and sign-out); as a safety net the value of any key matching `password`, `token`,
  `secret`, `hash` or `link` (`CREDENTIAL_KEY`: `newPassword`, `tokenHash`, `sessionSecret`, a
  confirmation event's `link`) is `[Redacted]`, an argon2 hash in PHC form (`$argon2id$...`) inside
  any string is masked, and so is a URL query's token (`?token=...` becomes `?token=[Redacted]`).
  `email-confirmation.test.ts` scans every line of a registration, resends and confirmations for the
  tokens and their hashes.

## Children

- [Waiting room](waiting-room.md): queue keys, Lua scripts, ordering invariants, `queue.*` API.
- [Catalog cache](catalog-cache.md): read-through Redis cache of `events.list` / `events.get`,
  keys, expiry, outage behaviour.
- [Languages](languages.md): locale-prefixed routes, the proxy's locale step, message files,
  locale formatting of dates and prices, the language switch.
