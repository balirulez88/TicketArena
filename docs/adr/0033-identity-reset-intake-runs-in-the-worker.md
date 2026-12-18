# 0033: Identity's reset intake runs in the worker

- **Status:** Accepted
- **Date:** 2026-12-18
- **Spec:** [Accounts, own orders and tickets, event search](../specs/accounts-orders-and-event-search.md)
  (password reset: "the request answers the same whether or not the email exists")
- **Amends:** [0032](0032-own-database-sessions-and-argon2id.md): its line "Only the web app's
  identity module reads them" (the `identity` schema)

## Context

ADR 0032 kept the `identity` schema to the web app's identity module. A password reset request
must answer the same, in content and in timing, whether or not the address has an account. When
the request itself looked the account up and issued the link, an unknown address returned at once
while a known one took the user row lock and wrote a token and a mail event, so the response time
could tell them apart; equal answers protected the content only.

## Decision

Identity's own code reads and writes the `identity` schema, in the web app and in the worker.

- A reset request writes only `user.password_reset_request_received` to the identity outbox, the
  same single insert for every address; it reads no account.
- The worker's identity consumer `identity-password-reset-request` (identity `processed_messages`,
  ADR 0007) then looks the address up and, for an account, issues the token and writes
  `user.password_reset_requested` in one transaction (ADR 0003).
- The code both apps run (`normalizeEmail`, token creation and hashing, `lockUser`,
  `issueRequestedResetLink`) lives in `packages/identity`, Identity's module in the sense of
  ADR 0009. No other service reads the schema.

## Alternatives considered

- **Look the account up in the request and pad its timing:** a padded delay hides only the
  measured part; a lock wait or a slow write still shows, and the padding costs every request.
- **A separate `identity.password_reset_requests` table the worker polls:** its own retention,
  but a new poller with its own retries and idempotency, all of which the outbox, the relay, the
  consumer runner, the DLQ and recovery already provide.

## Consequences

- The reset mail arrives after two relay hops instead of one.
- Every requested address, an unknown one included, is kept inside its event: in the outbox for
  14 days after it was published, in the stream for 7 days, and in the DLQ for 30 days when the
  request is dead-lettered. The producer checks the event against its contract, so a request is
  dead-lettered only after exhausting its retries.
- The worker now holds Identity code; a change to the `identity` schema must keep both apps'
  readers in step (`packages/identity`).
- **Request-time ordering.** Because the link is issued later, the consumer decides a request as
  of its event's `occurredAt` (the request's time at intake), not as of processing: a link only for an
  account that existed then (`users.createdAt <= occurredAt`) and whose password has not changed
  since (`users.passwordChangedAt`, set by every reset and change in the transaction that writes
  the hash, null since registration), and only while the request's 30 minutes last; the link
  expires `occurredAt` + 30 minutes. A late delivery therefore never issues a link that a later
  reset, change or registration would have ruled out.
- **The ordering rests on Postgres's clock.** Every time it compares comes from one clock, the
  database server's `clock_timestamp()` (`postgresClock` in `packages/identity`), never an app
  instance's: the request's `occurredAt` (read just before the intake insert),
  `users.createdAt` (read in the registration's transaction), `users.passwordChangedAt` (read after
  the user lock in the reset's and the change's transactions), the consumer's processing time for
  the 30 minutes (read after the user lock), and the redemption's check of the link's `expiresAt`.
  Clock skew between web and worker instances, even of hours, therefore cannot reorder a request
  against a registration, a reset or a change, nor lengthen or shorten a link. Only this event's
  `occurredAt` is read so; every other event keeps its producer's clock. Sessions, `usedAt` and
  `invalidatedAt` keep the app clock: nothing orders a request against them.
- **Deploy window.** A reset or change committed by the code before this one left
  `passwordChangedAt` null, so a request made before such a reset or change, and processed after
  the deploy, is not refused as `password_changed`; it still needs its 30 minutes to be running,
  so the exposure ends 30 minutes after the deploy.
- **One final outcome per request.** A request's decision is keyed by its event id: an issued
  link by its `password_reset_tokens` row, a link-less one (`no_account`, `password_changed`,
  `expired`) by a row in `identity.password_reset_request_outcomes`, written in the same
  transaction. Every delivery reads them first, so a redelivery under another message id never
  reconsiders the request.
- The outcomes table keeps no address. The retention job deletes its rows 14 days after
  `decidedAt`, as it ages the outbox: past the request's 30 minutes any delivery would be decided
  `expired` anyway.
- An address Postgres `jsonb` cannot store (a NUL or a lone UTF-16 surrogate) is recorded as the
  empty address, so it answers and is handled like an unknown one.
