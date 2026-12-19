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
- **Transaction ids are local to one database history.** `createdXid`, `passwordChangedXid` and the
  request snapshot in a pending intake event mean something only in the history of the cluster that
  assigned them, while the stream that carries the event is stored apart from Postgres and survives
  a restore of it.
  - _Only a request whose intake row is in this database is compared with its account._ The intake
    writes the event's outbox row in the transaction that takes the snapshot, so that row (by the
    event id and its event type) found in the database proves the snapshot's transaction is part of
    its history; a missing row means another history, or a row pruned 14 days after it was published
    (below). After the claim, the decision and the token (which keep their precedence: a decided
    request stays decided, an issued one stays issued), the consumer looks the row up; when it is
    missing, the request is decided `expired`, a recorded decision with no link, and the user simply
    asks again. The row's existence is enough: event ids are random UUIDs (`randomUUID`), so no
    other write of any history takes the same id, and the relay publishes the row's own payload, so
    the row and the event carry the same snapshot. A row is pruned only 14 days after it was
    published (ADR 0011's retention invariant), long past the request's 30 minutes, so a pruned row
    only decides `expired` a request that was expired anyway.
  - _Point-in-time restore_ (Neon's included): a physical copy up to the restore point, which then
    starts a new history. Transaction ids after the restore point are given again to other writes,
    and the stream may still hold requests recorded after it; their intake rows are not in the
    restored database, so the worker decides them `expired` on its own. A Neon branch is the same:
    requests recorded on the parent after the branch point have no row in the branch. That covers
    the requests the stream still has to deliver, but not those the broker had already acked: a
    request whose intake committed before the restore point and whose decision committed after it
    has its intake row back and its decision, token, mail and `processed_messages` receipt gone,
    while JetStream, stored apart, keeps its ack. A normal worker start never delivers it again, so
    it stays undecided. Likewise a request issued before the restore point and mailed after it has
    its decision and token back but no mail record and no Notification receipt, and nothing would
    mail it again. The restore also brings back each token's `usedAt` and `invalidatedAt` and each
    session's `revokedAt` as of the restore point, so a link redeemed or revoked after it, or a
    session ended after it (a sign-out everywhere, the revocations of a reset or a password
    change), would be usable again while not yet expired. A Neon restore in place changes the
    database under the running apps at once, so the
    [consumer-recovery runbook](../messaging/consumer-recovery.md#after-a-point-in-time-restore-of-postgres)
    first freezes deploys (`gh workflow disable Deploy`, so no push migrates the restored database
    or starts the worker), then takes both apps off the database **before** the restore or the
    branch switch: the worker with `fly scale count 0 --app ticketarena-worker`, and the web app,
    which redeems links and accepts sessions, by removing its `DATABASE_URL` from Vercel's
    Production environment (`vercel env rm DATABASE_URL production --yes`) and deploying again,
    from the commit of the current production deployment, checked out in a separate worktree,
    with the deploy workflow's install steps and commands (the token comes from the exported
    `VERCEL_TOKEN`, not the command line). Every other step runs from a recovery checkout of this
    ticket's commit or later, and before stopping anything the runbook checks that it has the
    runbooks and the reset consumers and that the restore point's schema has the
    `20261218200000_identity_reset_request_snapshot` migration (`_prisma_migrations`), that the
    `TICKETARENA` stream exists (`nats stream info TICKETARENA --json`), and that the web app's
    logs, across all of the project's deployments, reach back to the restore point and hold no
    line of the web logger (`"name":"web"`) with exactly `"msg":"password write committing"`
    (logged inside the transaction just before a reset or change commits), `"msg":"password reset"`
    or `"msg":"password changed"` (logged once it committed); when any check fails it stops,
    with production untouched, and points to
    [ticket 94](../../issues/94-point-in-time-restore-recovery-for-every-consumer.md). Vercel's
    runtime-log retention is short, so a restore point older than the retained logs always stops
    there. Right after the apps come off the database and immediately before the restore or the
    switch, after waiting 5 minutes for Vercel's log view to catch up, it checks the log tail since
    the pre-check and the stream again, and stops (undoing the shutdown) when either fails. A
    missing log line still cannot rule out a password write in every failure mode (a dropped line,
    or one held back by the log ingestion delay); that residual risk is ticket 94's. Every exit
    path from then on (success, the re-check's undo, the back-out) ends by removing the old web
    app's worktree and its pulled production environment file (`.vercel/`).
    Vercel has no scale-to-zero and the repository no maintenance mode; this mechanism is not
    verified on a deployment yet, earlier deployments keep their variables at their own URLs
    unless Deployment Protection covers them, and Skew Protection can route old browsers to the
    previous deployment. Where those cannot be ruled out, the runbook's safe variant first rotates
    the role's password on the branch production runs on, so no earlier deployment writes there,
    re-checks the logs up to that rotation, restores into a new branch, rotates the password there
    too (Neon keeps it in the Postgres catalog, so a restore can bring back an old one), checks the
    old one is refused, and only then switches the apps. On a branch, nothing points at it until the runbooks and replays below
    have run on it. Then, on the restored database, invalidate every still usable reset link (not
    used, not invalidated, not expired on Postgres's clock) and revoke every live session (not
    revoked, not expired), with the runbooks
    [`packages/db/prisma/runbooks/restore-invalidate-reset-tokens.sql`](../../packages/db/prisma/runbooks/restore-invalidate-reset-tokens.sql)
    and
    [`packages/db/prisma/runbooks/restore-revoke-sessions.sql`](../../packages/db/prisma/runbooks/restore-revoke-sessions.sql),
    run as `psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f packages/db/prisma/runbooks/restore-invalidate-reset-tokens.sql`
    and `psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f packages/db/prisma/runbooks/restore-revoke-sessions.sql`,
    and go on only when both psql runs exited 0 and both checks return 0:

    ```sql
    SELECT count(*) AS usable_reset_tokens FROM "identity"."password_reset_tokens" WHERE "usedAt" IS NULL AND "invalidatedAt" IS NULL AND "expiresAt" > now();
    SELECT count(*) AS live_user_sessions FROM "identity"."user_sessions" WHERE "revokedAt" IS NULL AND "expiresAt" > now();
    ```

    The database cannot tell a link or a session ended after the restore point from one nobody
    touched, so all of them go; the web refuses an invalidated link as `TOKEN_INVALID` ("This link
    is invalid or has expired.", with "Request a new link"), the same check that refuses the links a
    password change revoked (`after a password change, both are TOKEN_INVALID`,
    `apps/web/src/server/routers/password-reset.test.ts`), and the user requests a new one; a
    revoked session is a guest (`a revoked ta_auth is a guest`,
    `apps/web/src/server/routers/account.test.ts`), and every user signs in again. The runbooks'
    tests run each twice through psql: on a usable, a used, an invalidated and an expired token
    only the usable one is invalidated, on a live, a revoked and an expired session only the live
    one is revoked, and the second run changes nothing (`the reset-token runbook after a restore`,
    `the session runbook after a restore`, `packages/db/src/logical-restore-runbook.test.ts`). The
    password hash a reset or change replaced after the restore point comes back too: the restored
    database has no trace of that write and the runbook has no safe way to bring the newer one
    back, which is why the log checks above run before anything destructive. Then always
    re-publish the identity
    outbox with `outbox:republish --service identity` (its `--from` clamped to no earlier than 14
    days minus 5 minutes ago, so a row in the window's first minutes is never refused) from 10
    minutes before the earliest
    `PUBLISHED` row published in the last 14 days that is an undecided intake row or a reset mail
    event with no `SENT` notification record (UTC), and go on only when no reset row of that window
    is still `PUBLISHED`: nothing here proves the stream complete (a restored older JetStream
    volume keeps its start and loses its newest messages), so the stream's `first_ts` is a hint
    only and never skips the re-publish. An older row belongs to a request that expired long ago
    and needs no link; a `FAILED` row goes back through `outbox:requeue`; when the script refuses
    the `--from` as past the 14-day boundary, the runbook stops and points to ticket 94 rather than
    retry with the start the error names. That is the only stop after the restore (its facts
    exist only on the restored database), so the runbook backs out there: to the previous branch
    after a switch, or after an in-place restore to the pre-restore state (Neon's automatic backup
    branch is the expected route; a second restore to just before this one is an unverified
    fallback; neither is verified on this project), on which it first runs the two restore
    runbooks with their checks (harmless on a true pre-restore state), then points the apps back
    and unfreezes deploys. Then
    `pnpm --filter @ticketarena/worker consumer:recover --consumer identity-password-reset-request --ignore-ack-floor`
    and
    `pnpm --filter @ticketarena/worker consumer:recover --consumer notification-password-reset --ignore-ack-floor`
    (Notification's receipt and its per-event mail record keep a mail already recorded from being
    sent again); then start the worker first (`fly scale count 1 --app ticketarena-worker`), so the
    replays settle on a database no user writes and can be confirmed, and the web app last
    (`vercel env add DATABASE_URL production` with the pooled URL, then the same deploy
    commands), and unfreeze deploys last (`gh workflow enable Deploy`). A replayed mail
    of a link issued before the restore point carries an invalidated link, and one whose issuing
    decision the restore lost carries a link whose token is gone: both are refused at redemption,
    while a request the replay decides again inside its 30 minutes gets a new, usable link; Notification does not check expiry, so expect repeat mails of expired and dead links.
    `--ignore-ack-floor` drops the broker's ack point; the script scans
    the retained stream from its first message (ADR 0011's checkpoint scan, the whole 7-day
    retention, not a time) and starts at the first request with no receipt in the restored
    database. That start is at or before every request the restore lost, so no lost one is skipped;
    the tool takes no start time, and none is needed, since the scan covers more than the 30
    minutes plus a margin before the restore point that would suffice (an older request is decided
    `expired` anyway). Each replayed request then meets the restored database: one already decided
    is skipped by its receipt, or by its decision or its token (`issued`) when the receipt is gone;
    one whose intake row is there and that is undecided is decided normally, expiry first (30
    minutes or more after the request, `expired`; otherwise its outcome, a new link if it issues
    one, since the lost link's token is gone too); one whose intake row is missing is `expired`.
    The handler test proves the middle case
    (`a request replayed after a restore lost its decision and receipt …`,
    `apps/worker/src/identity/password-reset-request-handler.test.ts`); the replay's start, at the
    first message with no receipt, and its skip of the later messages that have one are ADR 0011's
    checkpoint scan, proved by AT-33 in `packages/messaging/src/consumer-recovery.test.ts`
    (`AT-33: processed {1, 2, 3, 5} and the consumer deleted, resumes at 4; 5 is redelivered and deduped`).

    **Known limits (ticket 94).** [Ticket 94](../../issues/94-point-in-time-restore-recovery-for-every-consumer.md) owns, and the runbook stops where one of
    them matters: a restore point older than this ticket's schema or than the retained web logs;
    proving stream coverage by
    event id (until then the window is always re-published); the bootstrap order for a missing
    `TICKETARENA` stream; `outbox:republish` applying the 14-day boundary itself in the same run;
    a recovery for every durable that writes to the restored database (until then, a restore that
    lost payment, refund or booking-saga receipts also needs the runbook's plain per-consumer
    replay of those durables); an `expired` decision for undecided intake rows older than the
    window; skipping reset mails older than their 30-minute TTL during a replay; and bringing back
    the password hashes changed after the restore point (a safe transfer from the pre-restore
    branch, or a forced reset).
  - _Logical restore into a new cluster_ (`pg_dump`/`pg_restore`, a move to another provider): it
    copies the intake rows but starts its own transaction ids, against which the copied ones are
    arbitrary: an account could stay invisible to every later request, or a pending request could
    see a writer that had not committed. The order is the point-in-time restore's (no intake, no
    account writes, no redemption, no session while the runbooks run):
    1. **Stop both apps before the dump is taken and restored**, with the runbook's commands
       (`gh workflow disable Deploy`; `fly scale count 0 --app ticketarena-worker`; the web
       app's `DATABASE_URL` removed from Vercel and deployed again).
    2. **Run the logical-restore runbook**
       [`packages/db/prisma/runbooks/logical-restore-reset-requests.sql`](../../packages/db/prisma/runbooks/logical-restore-reset-requests.sql)
       with psql set to stop at the first error, exactly as
       `psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f packages/db/prisma/runbooks/logical-restore-reset-requests.sql`
       (no `-1`: the file has its own `BEGIN`/`COMMIT`). psql's default reads on after a failed
       statement, so the lock, the xid rewrite or the decisions could fail, the `COMMIT` only roll
       back, and psql still exit 0. Go on only when psql exited 0 and the verification query
       returns 0 for both counts; that result proves the database is in
       the state the runbook commits, which is safe to restart on:

       ```sql
       SELECT (SELECT count(*) FROM "identity"."users" WHERE "createdXid" <> '2'::xid8 OR "passwordChangedXid" <> '2'::xid8) AS unfrozen_accounts, (SELECT count(*) FROM "identity"."outbox_events" e WHERE e."eventType" = 'user.password_reset_request_received' AND NOT EXISTS (SELECT 1 FROM "identity"."password_reset_request_decisions" d WHERE d."requestId" = e."id") AND NOT EXISTS (SELECT 1 FROM "identity"."password_reset_tokens" t WHERE t."id" = e."id")) AS undecided_requests;
       ```

    3. **Run the reset-token and the session runbooks** above, with the same commands and checks
       (`psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f packages/db/prisma/runbooks/restore-invalidate-reset-tokens.sql`
       and `psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f packages/db/prisma/runbooks/restore-revoke-sessions.sql`,
       each check returning 0): a dump taken before the last redemptions and sign-outs brings back
       `usedAt`, `invalidatedAt` and `revokedAt` just as a point-in-time restore does, and for a
       dump taken with the apps stopped it only costs the holders of a pending link a new request
       and every user a new sign-in.
    4. **Start the worker, then the web app**, pointed at the new cluster (the worker's direct
       URL in `fly secrets`, the web app's pooled URL with `vercel env add`, then the deploy
       commands; `DATABASE_URL_UNPOOLED` in GitHub), and then `gh workflow enable Deploy`.

    An intake left running is the hazard: its transaction,
    still open while the runbook reads the outbox, records no decision for its request, and a
    registration or password change committing after its snapshot would, after the reset to the
    frozen id 2, look committed when the request was made, so the request could get a link it must
    not. The runbook therefore starts with
    `LOCK TABLE "identity"."users", "identity"."outbox_events" IN EXCLUSIVE MODE`, which waits for
    every open writer of both tables and admits no new one until it commits, as a guard; it does not
    replace stopping the apps. Its test runs it twice on seeded data
    (`packages/db/src/logical-restore-runbook.test.ts`); a second run changes nothing, and run
    through psql with these flags on a database where a statement fails, psql exits non-zero and
    nothing changes.

    The frozen transaction id 2 makes every existing account and password write visible in every new
    snapshot; every request not yet decided (and not issued: a token with its id stands for its
    decision) gets its recorded `expired` decision, so a delivery of it from the stream or a
    re-publish finds the decision and decides nothing again. The requests are decided, not
    discarded: under [ADR 0011](0011-delivery-retry-dlq-recovery.md)'s recovery rule a replay may
    repeat a message but never skip an unprocessed one, and a decision row is what makes every
    later delivery of the request a no-op.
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
  as it would have no link anyway: after the claim, the decision, the token and the intake row,
  the consumer checks the expiry (on Postgres's clock, read after the user lock) before the account, so such a replay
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
