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
  same single insert for every address, after taking its place in `identity.account_event_seq`
  (`requestSeq`, see Consequences); it reads no account.
- The worker's identity consumer `identity-password-reset-request` (identity `processed_messages`,
  ADR 0007) then looks the address up and, for an account, issues the token and writes
  `user.password_reset_requested` in one transaction (ADR 0003).
- The code both apps run (`normalizeEmail`, token creation and hashing, `lockUser`,
  `nextAccountEventSeq`, `postgresClock`, `issueRequestedResetLink`) lives in `packages/identity`, Identity's module in the sense of
  ADR 0009. No other service reads the schema.

## Alternatives considered

- **Look the account up in the request and pad its timing:** a padded delay hides only the
  measured part; a lock wait or a slow write still shows, and the padding costs every request.
- **A separate `identity.password_reset_requests` table the worker polls:** its own retention,
  but a new poller with its own retries and idempotency, all of which the outbox, the relay, the
  consumer runner, the DLQ and recovery already provide.
- **Order the request against account changes by timestamps** (`occurredAt` against
  `users.createdAt` / a `passwordChangedAt`, all on Postgres's clock): two `timestamptz(3)` values
  tie within one millisecond, and a strict comparison then favours one side by convention, not by
  what happened first. One sequence gives every request and change a distinct place.
- **Keep link-less outcomes apart from issued links** (an outcomes table beside the token row as
  the issued marker): two primary keys in two tables let two concurrent deliveries each commit a
  different kind of decision; one decision row and a claim on the request do not.

## Consequences

- The reset mail arrives after two relay hops instead of one.
- Every requested address, an unknown one included, is kept inside its event: in the outbox for
  14 days after it was published, in the stream for 7 days, and in the DLQ for 30 days when the
  request is dead-lettered. The producer checks the event against its contract, so a request is
  dead-lettered only after exhausting its retries.
- The worker now holds Identity code; a change to the `identity` schema must keep both apps'
  readers in step (`packages/identity`).
- **Request-time ordering by one sequence.** Because the link is issued later, the consumer decides
  a request as of the request, not as of processing: a link only for an account registered before
  it and whose password has not been reset or changed since. "Before" is a place in one Postgres
  sequence, `identity.account_event_seq`, never a time: every reset request takes `nextval` at
  intake and carries it as `requestSeq`; a registration's insert takes `users.createdSeq` (the
  column's default); every reset and change takes `users.passwordChangedSeq` under the user lock in
  the transaction that writes the hash (null since registration). The consumer issues a link only
  if `createdSeq < requestSeq` and `passwordChangedSeq` is null or `< requestSeq`. Two places never
  tie, so a request and a change in the same millisecond still have one order, which two
  `timestamptz(3)` values could not give; and no instance's clock enters the order at all. A
  registration that took its place before the request but has not committed when the consumer looks
  the address up is not seen, and the request is decided `no_account`: that fails closed (no link),
  and the user asks again. A change cannot fall into that gap: it takes its place under the user
  lock, which the consumer waits for.
- **The 30 minutes run on Postgres's clock.** The request's `occurredAt` (read at intake), the
  consumer's processing time (read after its locks) and the redemption's two `expiresAt` checks all
  come from the database server's `clock_timestamp()` (`postgresClock` in `packages/identity`). A
  link expires `occurredAt` + 30 minutes, however late it is issued, and a request processed 30
  minutes or more after it is decided `expired`; clock skew between web and worker instances, even
  of hours, neither lengthens nor shortens a link. Only this event's `occurredAt` is read so; every
  other event keeps its producer's clock. Sessions, `usedAt`, `invalidatedAt` and
  `users.createdAt` keep the app clock: nothing orders a request against them.
- **One transaction decides each request, once.** Every outcome of a request (`issued`,
  `no_account`, `password_changed`, `expired`) is one row of
  `identity.password_reset_request_decisions`, keyed by the request's event id. The consumer first
  claims the request with `pg_advisory_xact_lock` on a key derived from that id, then reads the
  decision and returns it when there is one; only then does it look the address up, take the user
  lock, decide and write the decision row (with the token and `user.password_reset_requested` when
  `issued`), all in its transaction. Concurrent deliveries of one request under different message
  ids therefore wait for each other instead of deciding apart (one `no_account`, the other a link,
  around a registration committing between them), and the primary key is the final guarantee: two
  decisions of one request can never both commit. Lock order is the request's claim, then the user
  row; nothing that takes a user lock takes a claim.
- The decisions table keeps no address. The retention job deletes its rows 14 days after
  `decidedAt`, as it ages the outbox: past the request's 30 minutes any delivery would be decided
  `expired` anyway.
- **Before the sequence.** Its migration numbers existing users from the sequence in `createdAt`
  order, then existing password changes after all of them, and `setval` keeps the sequence past
  both, so every request recorded afterwards is ordered after every existing registration and
  change. Separately, it records an `issued` decision for every existing reset token, so a request
  whose link was issued before the migration keeps that one final decision and issues no second.
- **Deploy cutover.** The migration sets the `createdSeq` default before it backfills, so a
  registration is stamped the moment the column exists, and takes ACCESS EXCLUSIVE on
  `identity.users` until it commits: run it when registrations are quiet. It drops
  `users.passwordChangedAt` and renames `password_reset_request_outcomes` to
  `password_reset_request_decisions`, so code built before it fails against it (a reset or change
  writes the dropped column; the consumer reads the old table) and neither app can run old code
  past it. Order: migrate, then the worker, then the web, back to back. A
  `user.password_reset_request_received` recorded before the web carries `requestSeq` (the event is
  still `version: 1`) is not dead-lettered: the consumer accepts it without one and decides it
  `expired` with no link, because nothing orders it against the account's changes; the user asks
  again. The web always sends `requestSeq`, and its producer check still refuses an event without
  one.
- An address Postgres `jsonb` cannot store (a NUL or a lone UTF-16 surrogate) is recorded as the
  empty address, so it answers and is handled like an unknown one.
