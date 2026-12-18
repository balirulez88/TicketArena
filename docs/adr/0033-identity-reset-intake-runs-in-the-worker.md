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
  same single insert for every address, in one short transaction that takes no lock and records the
  request snapshot (`pg_current_snapshot()`, see Consequences); it reads no account and waits for no
  account writer.
- The worker's identity consumer `identity-password-reset-request` (identity `processed_messages`,
  ADR 0007) then looks the address up and, for an account, issues the token and writes
  `user.password_reset_requested` in one transaction (ADR 0003).
- The code both apps run (`normalizeEmail`, token creation and hashing, `lockUser`,
  `currentRequestSnapshot`, `writePassword`, `postgresClock`, `issueRequestedResetLink`) lives in
  `packages/identity`, Identity's module in the sense of ADR 0009. No other service reads the schema.

## Alternatives considered

- **Look the account up in the request and pad its timing:** a padded delay hides only the
  measured part; a lock wait or a slow write still shows, and the padding costs every request.
- **A separate `identity.password_reset_requests` table the worker polls:** its own retention,
  but a new poller with its own retries and idempotency, all of which the outbox, the relay, the
  consumer runner, the DLQ and recovery already provide.
- **Order the request against account changes by timestamps** (`occurredAt` against
  `users.createdAt` / a `passwordChangedAt`, all on Postgres's clock): two `timestamptz(3)` values
  tie within one millisecond, and a strict comparison then favours one side by convention, not by
  what happened first.
- **Order them by one sequence under a per-address lock** (round six of this change: every request,
  registration and password write took a place in `identity.account_event_seq`; account writers
  took a shared advisory lock on the address, the intake an exclusive one, so every smaller place had
  committed before a request took its own): the intake then waited for every writer of the address
  in flight, so its response time could reveal an account operation on the address, the very leak
  this ADR closes; and the previous web app's registrations during the deploy cutover took their
  place without the lock. A snapshot needs neither a lock nor any writer's cooperation.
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
- **Request-time ordering by Postgres's own visibility.** Because the link is issued later, the
  consumer decides a request as of the request, not as of processing: a link only for an account
  whose registration, and last password write if any, had committed when the request was recorded.
  "Had committed" is what Postgres itself knows about transactions, not a time or a counter:
  - the intake records the **request snapshot**, `pg_current_snapshot()` as text
    (`xmin:xmax:xip,…`), in the event's payload (`snapshot`), in the transaction that writes the
    event;
  - every account writer records its **account write xid**, `pg_current_xact_id()` (`xid8`):
    `users.createdXid` is the column's default, so the database stamps every insert, whatever code
    runs it (the previous web app's registrations during the cutover included);
    `users.passwordChangedXid` is set by every reset and change under the user lock, in the
    transaction that writes the hash (`writePassword`; null since registration);
  - the consumer issues a link only if `pg_visible_in_snapshot(createdXid, snapshot)` and
    `passwordChangedXid` is null or visible too. A transaction that committed before the snapshot is
    visible. One still running at the snapshot (in its `xip` list) or started after it (at or above
    `xmax`) is not, whenever it commits: such a registration decides `no_account`, such a password
    write `password_changed`. A request and a change in the same millisecond therefore still have
    one order, and no instance's clock enters it.

  The intake takes no lock at all, so it never waits for a writer of the address, and its path and
  timing are the same for every address, known or not, whatever is in flight. The writers need no
  extra lock either, and registration keeps its lock order (the presented session after the user
  insert), so the old and the new web app lock alike. The transaction ids are 64-bit (`xid8`, epoch
  included), so they never wrap around. A writer's id is taken at its first write or row lock (for
  a password write, `lockUser`'s `FOR UPDATE`), always before it commits, so a writer whose id the
  snapshot does not list as committed is not counted. Users that existed before the snapshot (its
  migration) carry the frozen transaction id 2, below every snapshot's `xmin` and so visible in
  every snapshot; a password already changed then carries it as `passwordChangedXid`.
- **Transaction ids are local to one Postgres cluster.** `createdXid`, `passwordChangedXid` and the
  request snapshot in a pending intake event mean something only in the cluster that assigned them.
  A Neon branch and a point-in-time restore are physical copies of the cluster and keep them, so
  nothing needs doing. A logical restore into a new cluster (`pg_dump`/`pg_restore`, a move to
  another provider) starts its own transaction ids, against which the copied ids are arbitrary: an
  account could stay invisible to every later request, or a pending request could see a writer that
  had not committed. Before the worker resumes there, first set `createdXid` and
  `passwordChangedXid` to the frozen transaction id 2 wherever they are set, so every existing
  account and password write is visible in every new snapshot, then decide every pending
  `user.password_reset_request_received` event `expired` (a decision row, no link) or discard it;
  the user simply asks again.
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
  no second link. Any other request replayed past its 30 minutes is decided `expired`, with no link,
  as it would have no link anyway: after the claim, the decision and the token, the consumer checks
  the expiry (on Postgres's clock, read after the user lock) before the account, so such a replay
  is `expired` whatever the account has become since, never `no_account` or `password_changed`.
- **Before the sequence and the snapshot.** Migration `20261218190000` numbered existing users and
  their password changes in `identity.account_event_seq` and records an `issued` decision for every
  existing reset token, overwriting a link-less outcome of the same request, so a request whose link
  was issued before it keeps that one final decision and issues no second. Migration
  `20261218200000` then replaces the sequence: it adds `createdXid` (2 for every existing user, then
  the `pg_current_xact_id()` default) and `passwordChangedXid` (2 where a password was already
  changed), and drops `createdSeq`, `passwordChangedSeq` and the sequence. It is a migration of its
  own on top of `20261218190000`, not an edit of it, because preview databases may have applied that
  one and `prisma migrate deploy` never re-applies a recorded migration: so they move forward without
  a reset.
- **Each migration is one explicit transaction.** `prisma migrate deploy` sends a migration to
  Postgres statement by statement, so each migration wraps itself in `BEGIN; … COMMIT;`. A failure
  leaves none of it applied (and Prisma records it as failed: `prisma migrate resolve
  --rolled-back`, then deploy again), and its ACCESS EXCLUSIVE lock on `identity.users` lasts from
  the first ALTER TABLE through both full-table backfill UPDATEs and the NOT NULL scan until COMMIT,
  so no registration interleaves with the backfill: run it when registrations are quiet. The snapshot
  migration holds the same lock; its ADD COLUMNs rewrite nothing (a constant default is stored once),
  and only its UPDATE of changed passwords and its DROP COLUMNs touch the table.
- **Deploy cutover.** The migrations drop `users.passwordChangedAt`, rename
  `password_reset_request_outcomes` to `password_reset_request_decisions` and replace the sequence
  by the account write xids.
  - _Production, from `main`:_ `main` has no password reset yet: no reset worker, no
    `passwordChangedAt`, no outcomes table, no reset tokens. The documented workflow
    ([deployment](../operations/deployment.md)) runs the four reset migrations, then deploys web
    and worker in parallel. In that window the old web serves no reset request and has no reset
    worker path to break, and the old worker reads none of what the migrations change. The old
    web's registrations get `createdXid` from the column default, from the database itself, so a
    registration the old web still has in flight when the new web records a reset request is not
    visible in that request's snapshot and the request is decided `no_account`, however soon after
    it commits, exactly as for the new web's registrations; one that committed before is visible.
    The old web also registers in the same lock order as the new one (the user insert, then the
    presented session), so two overlapping registrations of one address and session, one from each,
    meet at the email unique index and one is told the address is taken, as before. No intake event
    without a snapshot exists in production; the consumer would decide one `expired`, with no link,
    because nothing tells what had committed when it was made. The new web always sends the
    snapshot, and its producer check refuses an event without one.
  - _Preview databases that ran earlier versions of this change:_ a request may have both a
    link-less outcome and an issued token; the migration records it `issued`, the decision that
    version read. Intake events recorded by those versions without a snapshot (with a `requestSeq`
    or with neither) are decided `expired`. Migration `20261218190000` was edited in place in
    earlier rounds of this change, and `prisma migrate deploy` never re-applies a migration it has
    already recorded: a preview database that applied a version of it older than the
    single-transaction one with the `issued` precedence must be reset; one that applied the last
    version moves forward with `20261218200000`. Code built against those versions reads the dropped column or the old table and fails
    against the migrated schema: an old worker's delivery between the migration and the new worker
    fails, rolls back and is retried (as does a registration or password write of a web built
    against the sequence, which names `createdSeq` or `passwordChangedSeq`), and is dead-lettered only past the retry budget (ADR 0011);
    once the new worker runs, the retries succeed.
- An address Postgres `jsonb` cannot store (a NUL or a lone UTF-16 surrogate) is recorded as the
  empty address, so it answers and is handled like an unknown one.
