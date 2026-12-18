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
  same single insert for every address, in one short transaction after taking the address lock and
  its place in `identity.account_event_seq` (`requestSeq`, see Consequences); it reads no account.
- The worker's identity consumer `identity-password-reset-request` (identity `processed_messages`,
  ADR 0007) then looks the address up and, for an account, issues the token and writes
  `user.password_reset_requested` in one transaction (ADR 0003).
- The code both apps run (`normalizeEmail`, token creation and hashing, `lockUser`,
  `nextAccountChangeSeq`, `nextResetRequestSeq`, `postgresClock`, `issueRequestedResetLink`) lives in `packages/identity`, Identity's module in the sense of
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
  `timestamptz(3)` values could not give; and no instance's clock enters the order at all.
- **The address lock: every smaller place has committed.** A place orders when it was handed out,
  not when its transaction commits. Without more, a registration or password write could take a
  smaller place than a request and commit only after the consumer looked at the account, and the
  consumer would decide on a state the request never saw. So every place is taken under a
  transaction-scoped advisory lock on the normalized address,
  `hashtextextended('account_email:' || email, 0)`: account writers (registration, reset redemption,
  password change; `nextAccountChangeSeq`) take it with `pg_advisory_xact_lock_shared` and then
  `nextval`, as late as possible, after their other locks, so it lives until they commit; a password
  writer reads the user's email under the user lock. The intake (`nextResetRequestSeq`) runs in one
  short transaction: `pg_advisory_xact_lock` (exclusive) on the same key, `nextval`, the
  Postgres clock read (`occurredAt`), the outbox insert, commit. The exclusive lock waits for every writer of the address in flight, and each of
  them took its place while holding the shared lock, so every smaller place has committed before
  `requestSeq` exists; a writer that starts later waits for the intake and takes a larger place.
  Lock order: user row, then session row, then the address lock; the intake takes only the address
  lock, so no cycle is possible. The one exception is a 64-bit hash collision between an address
  key and a request-claim key (below): a writer holding a user row could then wait on a consumer's
  claim while that consumer waits on the user row. Postgres's deadlock detector breaks such a cycle
  by aborting one transaction, and the consumer retries. The intake takes the lock for every address, with or without an
  account, so its path is the same for all of them; it waits only while a writer of that very
  address is in flight.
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
- **Decision retention and token precedence.** The decisions table keeps no address. The retention
  job deletes its rows 14 days after `decidedAt`, as it ages the outbox. `outbox:republish` can
  still replay a request under its original id after that (a re-published row gets a new
  `publishedAt`, and the processed-messages receipt is pruned on the same 14 days), so the consumer
  also treats an existing reset token whose id is the request's as that request's `issued`
  decision, before it decides anything. Tokens are never pruned (only deleted with their user), so
  they outlive the decision row whatever the republish window: an issued request stays issued, with
  no second link, and any other request replayed past its 30 minutes is decided `expired`, with no
  link, as it would have no link anyway.
- **Before the sequence.** Its migration numbers existing users from the sequence in `createdAt`
  order, then existing password changes after all of them, taking every number with `nextval`, so
  the sequence already stands past both (no `setval`, which could only move it back) and every
  request recorded afterwards is ordered after every existing registration and change. Separately,
  it records an `issued` decision for every existing reset token, overwriting a link-less outcome of
  the same request, so a request whose link was issued before the migration keeps that one final
  decision and issues no second.
- **The migration is one explicit transaction.** `prisma migrate deploy` sends a migration to
  Postgres statement by statement, so the migration wraps itself in `BEGIN; … COMMIT;`. A failure
  leaves none of it applied (and Prisma records it as failed: `prisma migrate resolve
  --rolled-back`, then deploy again), and its ACCESS EXCLUSIVE lock on `identity.users` lasts from
  the first ALTER TABLE through both full-table backfill UPDATEs and the NOT NULL scan until COMMIT,
  so no registration interleaves with the backfill: run it when registrations are quiet.
- **Deploy cutover.** The migration drops `users.passwordChangedAt` and renames
  `password_reset_request_outcomes` to `password_reset_request_decisions`.
  - _Production, from `main`:_ `main` has no password reset yet: no reset worker, no
    `passwordChangedAt`, no outcomes table, no reset tokens. The documented workflow
    ([deployment](../operations/deployment.md)) runs the three reset migrations, then deploys web
    and worker in parallel. In that window the old web serves no reset request and has no reset
    worker path to break, and the old worker reads none of what the migrations change; the old
    web's registrations still get `createdSeq` from the column default. No intake event without
    `requestSeq` exists in production; the consumer would decide one `expired`, with no link,
    because nothing orders it against the account's changes. Only a registration the old web still
    has in flight when the new web takes its first reset request takes no address lock; if it
    commits after the consumer looked, the request is decided `no_account`: no link, and the user
    asks again. The new web always sends `requestSeq`, and its producer check refuses an event
    without one.
  - _Preview databases that ran earlier versions of this change:_ a request may have both a
    link-less outcome and an issued token; the migration records it `issued`, the decision that
    version read. Intake events recorded by those versions without `requestSeq` are decided
    `expired`. Migration `20261218190000` was edited in place after an earlier version of this
    change had been applied, and `prisma migrate deploy` never re-applies a migration it has
    already recorded: a preview database that applied an earlier version of it must be reset to
    get the `issued` precedence and the single-transaction migration. Code built against those versions reads the dropped column or the old table and fails
    against the migrated schema: an old worker's delivery between the migration and the new worker
    fails, rolls back and is retried, and is dead-lettered only past the retry budget (ADR 0011);
    once the new worker runs, the retries succeed.
- An address Postgres `jsonb` cannot store (a NUL or a lone UTF-16 surrogate) is recorded as the
  empty address, so it answers and is handled like an unknown one.
