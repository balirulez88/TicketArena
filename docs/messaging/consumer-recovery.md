# Runbook: consumer recovery and outbox re-publish

[← Async messaging](index.md)

Use this runbook to recreate a durable consumer, to replay a dead-lettered message after its cause
is fixed, or to recover from broker data loss. The rules come from
[ADR 0011](../adr/0011-delivery-retry-dlq-recovery.md). The guiding principle: **replaying a processed
message is fine, skipping an unprocessed one is not.** Every consumer deduplicates on its
`processed_messages` row (the envelope id, `Nats-Msg-Id`), so these tools over-replay on purpose.

## 0. Prefer an in-place update

Do not recreate a consumer just to change its settings. The worker's start applies `ensureTopology()`
and converges each durable it subscribes (`AckWait`, `MaxDeliver`, filter subject) in place, without
moving its position. Recreate only when the durable is gone (deleted, or lost with the broker's data),
or when you must move its start, for example to replay a dead-lettered message.

## 1. Stop the consumer

Stop the worker first, so no consumer is running while its durable is recreated:
`fly scale count 0 --app ticketarena-worker`. Bring it back after step 2 with `fly scale count 1 --app ticketarena-worker`.
The worker's start finds the recreated durable and keeps its start position.

## 2. Recreate the consumer

From the repository root, with `DATABASE_URL` (the direct URL), `NATS_URL` and, for the Fly NATS,
`NATS_TOKEN` set:

```bash
pnpm --filter @ticketarena/worker consumer:recover --consumer <durable name> [--ignore-ack-floor]
```

The consumer is one of the worker's durables (`payment`, `payment-refund`, `booking-saga`,
`booking-saga-failed`, `booking-saga-refunded`, `notification`, `notification-cancelled`,
`notification-expired`, `notification-refund-requested`, `notification-refunded`,
`notification-verification`, `notification-password-reset`, and Identity's
`identity-password-reset-request`). The script uses that
consumer's own filter subject and its own service's `processed_messages`. An unknown name is refused,
and the error lists the valid ones. The script deletes the durable if it exists and creates it again
with the worker's settings. It prints the rule it used and the first stream sequence the consumer
will deliver. It tries the rules in this order:

1. **Ack floor.** The durable exists with the same filter: delivery starts at
   `ack_floor.stream_seq + 1`. Every message at or below the floor is settled. Messages above it may
   have been processed out of order and are delivered again, then deduplicated (AT-32).
2. **Checkpoint scan.** There is no ack floor (the durable is gone, or you passed
   `--ignore-ack-floor`), but `processed_messages` is a reliable checkpoint. The script scans the
   retained stream from its first message with the consumer's filter, checks each envelope id
   against the consumer's `processed_messages`, and starts at the **first message without a row**.
   Later processed messages are delivered again and deduplicated (AT-33: with {1, 2, 3, 5} processed
   it starts at 4, and 5 comes again as a duplicate). If every retained message has a row, it starts
   after the stream's last message. The scan counts as finished only when it reaches the stream's
   last message, or when the stream confirms that no matching message is left. If a pull comes back
   empty while matching messages remain (a slow link, a reader reset), the script fails with an
   error naming the consumer and the last sequence it reached. It has changed nothing at that
   point, so rerun it. The checkpoint is reliable when the stream's first retained
   message is newer than the 14-day `processed_messages` retention, so no row for a retained
   message can have been deleted yet. With the stream's 7-day `max_age` that is always true unless
   the stream was reconfigured.
3. **Earliest.** No reliable checkpoint: delivery starts at the earliest retained message, and
   everything already processed is deduplicated (AT-34).

The script **never** derives a start from a timestamp or from "the highest processed sequence minus a
margin". Messages are processed out of order, so a message below the highest processed one can still
be unprocessed. The current time only decides whether rule 2 may be used.

### Replaying a dead-lettered message

A dead-lettered message ([DLQ](index.md#worker-relay-and-consumer-runner), copy on
`ta.dlq.<consumer>`) is terminated. JetStream counts a terminated message as settled, so the ack
floor has already moved past it and rule 1 would never deliver it again. Once the cause is fixed and
deployed:

1. Read the copy from `TICKETARENA_DLQ` (`nats stream get TICKETARENA_DLQ <seq>`): the
   `TA-DLQ-Stream-Seq`, `TA-DLQ-Cause` and `TA-DLQ-Reason` headers, and the original envelope as the
   body (a copy with `TA-DLQ-Part` headers is split: join the parts' bodies in order, or use
   `readDeadLetters`). Check in [ADR 0022's table](../adr/0022-terminal-failed-outbox-events.md)
   that applying it now converges.
2. Stop the worker, then run `consumer:recover --consumer <name> --ignore-ack-floor`. Rule 2 starts at
   the first message without a `processed_messages` row, which is the dead-lettered one or an earlier
   unprocessed one.
3. Start the worker. A message that is still poison is dead-lettered again. Inside the DLQ's
   10-minute duplicate window the broker stores no second copy.

This is the "operator's replay" that ADR 0022's table and the
[FAILED outbox runbook](failed-outbox-event.md) refer to.

### After a point-in-time restore of Postgres

A point-in-time restore (or a switch to a Neon branch) rolls `processed_messages` and the consumers'
effects back to the restore point, while JetStream, stored apart, keeps every ack. A message
processed after the restore point is then acked but unprocessed in the restored database, and a
normal worker start never delivers it again. This holds for every consumer whose
`processed_messages` and effects live in the restored database: each one needs the same
`consumer:recover --consumer <name> --ignore-ack-floor` replay, with the worker stopped, before
the worker runs on it (the names are in `apps/worker/src/consumers.ts`: `payment`,
`payment-refund`, `booking-saga`, `booking-saga-failed`, `booking-saga-refunded`, the
`notification*` consumers and `identity-password-reset-request`). Scoping that full multi-consumer
procedure (which consumers, in which order, and what a replayed effect means outside the database)
is [ticket 94](../../issues/94-point-in-time-restore-recovery-for-every-consumer.md) (see "Known limits (ticket 94)" below). The case documented here in detail is the password reset chain
([ADR 0033](../adr/0033-identity-reset-intake-runs-in-the-worker.md)): Identity's reset consumer,
where the restore leaves a request recorded before the restore point and decided after it
undecided, and the reset mail consumer behind it, where the restore leaves a link issued before the
restore point and mailed after it unmailed. The restore also brings back each reset link's
`usedAt` and `invalidatedAt` and each user session's `revokedAt` as of the restore point, so a
link redeemed or revoked after it, or a session ended after it (a sign-out, a sign-out everywhere,
the revocations of a password reset or change), would work again while not yet expired. A Neon
restore in place changes the database under the running apps at once, so deploys are frozen and
both apps come off the database **before** the restore, and neither runs on the restored database
until step 7. Where earlier deployments or Vercel's Skew Protection cannot be ruled out, use the
[safe variant](#safe-variant-a-branch-with-a-new-password) instead of an in-place restore. From
the repository root with the variables of section 2 (Recreate the consumer), set as described in
[Secrets on the command line](#secrets-on-the-command-line):

1. **Before the restore or the branch switch, freeze deploys and take both apps off the
   database.**
   - Deploys: `gh workflow disable Deploy` (the `name:` of `.github/workflows/deploy.yml`). While
     it is enabled, a push to `main` would run `prisma migrate deploy` on the restored database
     before the runbooks below, and `flyctl deploy` could start the worker. Then wait until no
     Deploy run is in progress (`gh run list --workflow Deploy --limit 5`).
   - The worker: `fly scale count 0 --app ticketarena-worker`.
   - The web app (it redeems reset links and accepts sessions): Vercel has no scale-to-zero and
     the repository no maintenance mode, so remove its database setting and deploy it again
     ([why, and the limits](#taking-the-web-app-off-the-database)). Deploy the commit the
     **current production deployment** was built from, not the tip of `main`, which may hold a
     commit that never deployed (its CI failed, or its migrations are not applied). Find it in
     Vercel → Project → Deployments: open the deployment marked Production (Current) and copy
     its commit; if it shows none, take the commit of the Deploy run (GitHub → Actions → Deploy)
     whose job "Deploy the web app to Vercel" made it. Check that commit out
     (`git checkout <commit>`) and, at the repository root, with `VERCEL_TOKEN`, `VERCEL_ORG_ID`
     and `VERCEL_PROJECT_ID` exported (the values of the GitHub secrets of the same names), run
     the deploy workflow's own install steps and commands (`.github/workflows/deploy.yml`, job
     `web`):

     ```bash
     pnpm install --frozen-lockfile
     npm install --global vercel@66.6.0
     vercel env rm DATABASE_URL production --yes
     vercel pull --yes --environment=production
     vercel build --prod
     vercel deploy --prebuilt --prod
     ```

     The workflow passes the token as `--token="$VERCEL_TOKEN"`; the pinned CLI reads the
     exported `VERCEL_TOKEN` itself, so here it stays out of the shell history and `ps`. Wait
     until the deploy has finished: a request that reads the database (signing in, for example)
     must now fail, with an error naming `DATABASE_URL` in Vercel → Project → Logs.

   Only then restore in place, or create the branch. On a branch, run steps 2 to 6 with
   `DATABASE_URL` set to the **branch's** direct URL, and point no app at the branch before step 7.
2. **Invalidate every reset link and revoke every session still usable on the restored
   database**, before anything can redeem, mail or present one:
   `psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f packages/db/prisma/runbooks/restore-invalidate-reset-tokens.sql`,
   then
   `psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f packages/db/prisma/runbooks/restore-revoke-sessions.sql`.
   Each runs in its own transaction (`BEGIN`/`COMMIT` in the file). The first sets `invalidatedAt`
   on every token that is not used, not invalidated and not expired on Postgres's clock; the
   second sets `revokedAt` on every session that is not revoked and not expired, so it ends
   every live session, like `revokeUserSessions` (the database cannot tell a link or a session
   ended after the restore point from one nobody touched). A used, invalidated, revoked or expired row is left as
   it is, so a second run changes nothing. Go on only when both psql runs exited 0 (with
   `ON_ERROR_STOP` a failed statement exits non-zero and commits nothing) and both checks return 0:

   ```sql
   SELECT count(*) AS usable_reset_tokens FROM "identity"."password_reset_tokens" WHERE "usedAt" IS NULL AND "invalidatedAt" IS NULL AND "expiresAt" > now();
   SELECT count(*) AS live_user_sessions FROM "identity"."user_sessions" WHERE "revokedAt" IS NULL AND "expiresAt" > now();
   ```

   An invalidated link is refused at redemption like a used one: the web answers `TOKEN_INVALID`,
   shows "This link is invalid or has expired." and offers "Request a new link"
   (`/forgot-password`). A user with a pending reset requests a new link. A revoked session is a
   guest (`a revoked ta_auth is a guest`, `apps/web/src/server/routers/account.test.ts`): every
   user signs in again. **The old password comes back too**: a user who changed or reset the
   password after the restore point has the previous password again, and the restored database
   has no trace of the change. Undo it from the pre-restore state, where one exists, before step
   7 ([the revived password hashes](#between-steps-6-and-7-the-revived-password-hashes)).
3. **Check that the stream still covers every undecided request and every unmailed link.** The
   replays below read only what the stream retains. After a restore to a point older than the
   stream's first message, or after the stream was recreated, an event the relay published (its
   identity outbox row is `PUBLISHED`) may no longer be in the stream, and no replay would deliver
   it: an undecided request (`user.password_reset_request_received`) would never be decided, and a
   link decided `issued` but not mailed (`user.password_reset_requested` with no `SENT` record in
   `notification.notifications` under its key `event:<event id>`) would never be mailed, even
   while it is still inside its 30 minutes. Find the earliest of each, inside the 14-day replay
   window, on the restored database:

   ```sql
   SELECT (SELECT min(e."publishedAt") AT TIME ZONE 'UTC' FROM "identity"."outbox_events" e WHERE e."eventType" = 'user.password_reset_request_received' AND e."status" = 'PUBLISHED' AND e."publishedAt" >= (now() AT TIME ZONE 'UTC') - interval '14 days' AND NOT EXISTS (SELECT 1 FROM "identity"."password_reset_request_decisions" d WHERE d."requestId" = e."id") AND NOT EXISTS (SELECT 1 FROM "identity"."password_reset_tokens" t WHERE t."id" = e."id")) AS earliest_undecided_published, (SELECT min(e."publishedAt") AT TIME ZONE 'UTC' FROM "identity"."outbox_events" e WHERE e."eventType" = 'user.password_reset_requested' AND e."status" = 'PUBLISHED' AND e."publishedAt" >= (now() AT TIME ZONE 'UTC') - interval '14 days' AND NOT EXISTS (SELECT 1 FROM "notification"."notifications" n WHERE n."dedupeKey" = 'event:' || e."id" AND n."status" = 'SENT')) AS earliest_unmailed_published;
   ```

   `publishedAt` is a `timestamp` holding UTC wall time; `AT TIME ZONE 'UTC'` turns it into a
   `timestamptz`, so the result is an instant, not a wall time. Run `SET TIME ZONE 'UTC';` first
   and psql prints it in UTC (`2026-12-19 10:00:00+00`); `--from` takes an ISO time with an offset,
   so write it with `T` and `Z` (`2026-12-19T09:50:00Z` with the margin below). The 14-day bound is the republish tool's own replay window; an older row is
   covered by "Beyond the 14 days" in step 4. Take the earlier of the two values, and the stream's
   first retained message: `nats stream info TICKETARENA --json`, fields `state.first_seq` and
   `state.first_ts`. The stream covers both when both values are null, or when `first_ts` is
   earlier than the earlier value by at least 10 minutes (the relay sets `publishedAt` on the
   worker's clock, after the broker stored the message). This comparison cannot prove that the
   stream's end is intact: a restored older JetStream volume keeps its start but loses its newest
   messages. Until ticket 94 lands, re-publish in step 4 the whole window you cannot verify (within the
   14 days). A `PENDING` row needs no check: the relay
   publishes it when the worker starts. A `FAILED` row of either event type
   (`SELECT "id", "eventType" FROM "identity"."outbox_events" WHERE "status" = 'FAILED' AND "eventType" IN ('user.password_reset_request_received', 'user.password_reset_requested');`)
   is never re-published by step 4: send each one back through the
   [FAILED-outbox runbook](failed-outbox-event.md#4-requeue), once its cause is fixed:
   `pnpm --filter @ticketarena/worker outbox:requeue --service identity --id <outbox id> --operator <your name> --reason "<what you fixed>"`.
   Otherwise there is a gap: go to step 4, else skip it.
4. **Close a gap from the outbox** ([section 3](#3-beyond-the-stream-re-publish-from-the-outbox)):
   `pnpm --filter @ticketarena/worker outbox:republish --service identity --from <the earlier value minus 10 minutes> --to <now> --operator <your name> --reason "point-in-time restore: stream gap"`.
   Both event types are rows of the identity outbox (Identity's background step writes the mail
   event in the decision's transaction), so `--service identity` re-publishes both. A wider window
   is safe: a re-published request already decided is skipped by its receipt, decision or token,
   and a mail with a `SENT` record is never sent again. If the 10 minutes take `--from` past the
   14-day window, the script refuses it and names the window's start: pass that.
   It moves the identity rows `PUBLISHED` in that range back to `PENDING`, and the relay publishes
   them again under their original ids when the worker starts, after the replays below are set up,
   so the recreated durables receive them. That includes the reset mails
   (`user.password_reset_requested`) and confirmation mails of the window: Notification skips one
   it has a receipt for in the restored database and mails one it has not. `--from` must lie in the
   14-day replay window, and the script refuses an earlier one. **Beyond the 14 days** nothing can
   be re-published, and nothing needs to be: an undecided intake row published more than 14 days
   ago belongs to a request that expired long ago, so it never had or gets a link, and an unmailed
   link from then expired long ago too. The row remains
   undecided until the retention job prunes it at its next hourly run (or stays, undecided, when it
   has `outbox_event_history`, kept for its audit); a later delivery of it (a DLQ copy is kept 30
   days) is decided `expired`. A request whose intake row was already pruned leaves nothing to
   decide. No tool records an `expired` decision for such a row after a point-in-time restore (the
   logical-restore runbook also freezes the account xids, which is wrong here; do not use it);
   recording one is [ticket 94](../../issues/94-point-in-time-restore-recovery-for-every-consumer.md).
5. **Replay the reset consumer:**
   `pnpm --filter @ticketarena/worker consumer:recover --consumer identity-password-reset-request --ignore-ack-floor`.
   Rule 2 scans the whole retained stream and starts at the first request with no row in the
   restored `processed_messages`, which is at or before every request the restore lost. The script
   takes no start time; the scan reaches further back than the 30 minutes (plus a margin) before
   the restore point that would be enough, since an older request is decided `expired` anyway.
6. **Replay the reset mail consumer:**
   `pnpm --filter @ticketarena/worker consumer:recover --consumer notification-password-reset --ignore-ack-floor`.
   A request decided `issued` before the restore point and mailed after it has its decision, its
   token and its `user.password_reset_requested` outbox row back, but no notification record and
   no Notification receipt; step 5 skips the request by its decision and writes no new mail event,
   and the broker keeps Notification's ack. The scan starts at the first mail event with no row in
   the restored `notification` `processed_messages`. Notification is idempotent on that receipt and
   on its record per event and channel (`event:<event id>`, a `SENT` record is never sent again),
   so a mail the restored database had recorded is not sent again, and one it had not is sent
   once. **A replayed mail carries a dead link.** A mail of a link issued before the restore point
   carries its restored token, which step 2 invalidated: the web refuses it (`TOKEN_INVALID`,
   "This link is invalid or has expired.", with "Request a new link"), and the user requests a new
   one. The stream also holds mail events whose issuing decision the restore lost (decided after
   the restore point); they are delivered too, and their link is refused the same way (its token
   is gone), while step 5 decides their request again and mails a new link, issued after step 2
   and so usable, if it is still inside its 30 minutes. No password can be changed with a dead
   link. Steps 5 and 6 may run in either order. **Expect repeat mails:** Notification does not
   check a link's expiry, so this replay (and a step 4 re-publish) mails again every reset link of
   the retained window it has no receipt for, including links that expired long ago and dead links
   of decisions the restore lost. None of them can change a password, but users may be confused or
   alarmed; decide whether to tell the affected users (the addresses are the `recipient` of the
   `password-reset` records sent after the worker starts). Skipping a reset mail older than its
   token TTL (30 minutes) during a replay is [ticket 94](../../issues/94-point-in-time-restore-recovery-for-every-consumer.md).

#### Between steps 6 and 7: the revived password hashes

The restore brought back, for every user
who changed or reset the password after the restore point, the previous `passwordHash`. Where the
pre-restore state still exists, write the newer hash back before any app starts. After a branch
switch it is the branch production ran on before the switch. After an in-place restore it is
the backup branch Neon keeps of the branch's state before the restore, if a pre-restore branch
exists (look in the Neon console's branch list; Neon names it after the restored branch with
`_old_` and a timestamp). Point `PRE_RESTORE_URL` at its direct URL (password-free, as below), then
export every user's id and hash from it and write each differing hash back on the restored
database, in one transaction:

```bash
psql "$PRE_RESTORE_URL" -X -v ON_ERROR_STOP=1 -c '\copy (SELECT "id", "passwordHash" FROM "identity"."users") TO pre-restore-hashes.csv WITH (FORMAT csv)'
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 <<'SQL'
CREATE TEMP TABLE pre_restore_hashes ("id" uuid PRIMARY KEY, "passwordHash" text NOT NULL);
\copy pre_restore_hashes FROM 'pre-restore-hashes.csv' WITH (FORMAT csv)
BEGIN;
UPDATE "identity"."users" u SET "passwordHash" = p."passwordHash", "passwordChangedXid" = pg_current_xact_id() FROM pre_restore_hashes p WHERE p."id" = u."id" AND u."passwordHash" <> p."passwordHash";
COMMIT;
SELECT count(*) AS differing_hashes FROM pre_restore_hashes p JOIN "identity"."users" u ON u."id" = p."id" WHERE u."passwordHash" <> p."passwordHash";
SQL
rm pre-restore-hashes.csv
```

Go on only when psql exited 0 and `differing_hashes` is 0. The update records its transaction as
each user's last password write (`passwordChangedXid`), as a reset or a change does, so a reset
request recorded before it issues no link. The file holds every password hash: keep it on the
operator's machine only and delete it as shown. A user who registered after the restore point is
not in the restored database and has no hash to write back. Writing the hash back is the cheap
route; the alternative, forcing each of those users to reset, has no tool yet. Without a
pre-restore branch (it was deleted, or the restore went through another tool) this step finds
nothing, and every user who changed the password after the restore point keeps the previous one:
tell users to reset if they changed their password recently. Automating this step is
[ticket 94](../../issues/94-point-in-time-restore-recovery-for-every-consumer.md).

7. **Start the worker first, then the web app, then unfreeze deploys.** After a branch switch,
   first point both at the branch: `fly secrets import --app ticketarena-worker --stage` reads
   `DATABASE_URL=<the branch's direct URL>` from standard input (type it, then Enter and
   Ctrl-D), then `fly secrets deploy --app ticketarena-worker`; and `gh secret set
   DATABASE_URL_UNPOOLED` prompts for the same URL, so the next deploy migrates the branch. Then:
   - the worker: `fly scale count 1 --app ticketarena-worker`. Wait for `worker listening` in
     `fly logs --app ticketarena-worker`, and for the replayed consumers to catch up
     ([Confirm](#confirm));
   - the web app, from the same checkout and variables as step 1:

     ```bash
     vercel env add DATABASE_URL production
     vercel pull --yes --environment=production
     vercel build --prod
     vercel deploy --prebuilt --prod
     ```

     `vercel env add` asks for the value: the **pooled** URL (the branch's after a switch). Check
     that signing in works again;
   - deploys: `gh workflow enable Deploy`. A push to `main` while it was disabled started no
     deploy; if `main` moved meanwhile, run it by hand (`gh workflow run Deploy --ref main`).

   The worker goes first because the web app is the only way users change the database: with it
   still off, the relay publishes step 4's rows and the replays settle every lost request and mail
   on a database nobody else writes, and you confirm the recovery before users sign in, request
   links and book again. The web app needs nothing from the worker to start, and requests it
   records meanwhile wait in the outbox, so starting it last costs only the minutes of the
   replays.

Each replayed request meets the restored database: one already decided is skipped by its
`processed_messages` row, or by its decision or its token (`issued`) where the row is gone; one
whose intake row is there and that has no decision is decided normally, expiry first; one whose
intake row is missing (recorded in the discarded history) is decided `expired`.

**The other consumers.** The steps above recover the password reset chain only. Until ticket 94
lands, a restore that lost the receipts of other consumers needs
[section 2](#2-recreate-the-consumer)'s replay for each of their durables too, run with the
worker stopped, next to steps 5 and 6: a lost payment or refund receipt needs `payment` and
`payment-refund`, a lost booking-saga receipt needs `booking-saga`, `booking-saga-failed` and
`booking-saga-refunded`, and the mails they cause need `notification`, `notification-cancelled`,
`notification-expired`, `notification-refund-requested`, `notification-refunded` and
`notification-verification` (the names in `apps/worker/src/consumers.ts`), each as
`consumer:recover --consumer <name> --ignore-ack-floor`. Each deduplicates on its own restored
`processed_messages`; what a replayed effect means outside the database (a payment provider
call, a mail sent twice) is not analysed here and is ticket 94's.

#### Taking the web app off the database

The repository has no maintenance mode or kill switch for the web app, and Vercel has no
scale-to-zero: a deployment's functions run whenever a request arrives. What keeps them off
Postgres is their setting: without `DATABASE_URL`, every request that needs the database fails
at `parseServerEnv`'s database slice with an error naming `DATABASE_URL`, and opens no
connection; pages that need no database still answer. A Vercel environment variable reaches only
deployments made after the change, so step 1 deploys again with the deploy workflow's own
commands (the project's git deployments are off). Limits, stated plainly:

- **Not verified on a deployment yet**, like the other first-deploy checks in
  [Deployment and operations](../operations/deployment.md).
- Until the new deployment is live (the minutes of its build) the previous one still serves:
  restore only after it is.
- Earlier deployments keep the variables they were deployed with and stay reachable at their own
  deployment URLs unless the project's Deployment Protection covers them; check that in Vercel →
  Settings → Deployment Protection.
- **Skew Protection.** If it is on, requests from browsers that loaded the previous deployment
  can still be routed to that deployment, which still has `DATABASE_URL`. Check that it is off
  (Vercel → Project Settings → Advanced).
- Where earlier deployments or Skew Protection cannot be ruled out, removing the setting is not
  enough: cut the credential itself with the
  [safe variant](#safe-variant-a-branch-with-a-new-password).

#### Safe variant: a branch with a new password

On Neon a role's password lives in the Postgres catalog, so an in-place restore can bring back the
password the role had at the restore point, and a deployment that still holds an old
`DATABASE_URL` would work again. When earlier deployments (Deployment Protection) or Skew
Protection cannot be ruled out:

1. Do step 1 as written, but restore **into a new branch** from the restore point instead of in
   place.
2. Reset the role's password on that branch (Neon console: the branch → Roles → Reset password),
   and build the branch's direct and pooled URLs with the new password.
3. Check that the old password is refused: with `PGPASSWORD` set to the old password,
   `psql "<the branch's direct URL, password-free>" -X -c 'SELECT 1'` must fail with a password
   authentication error.
4. Run steps 2 to 6 there, then the
   [revived password hashes](#between-steps-6-and-7-the-revived-password-hashes) step with the
   branch production ran on as the pre-restore state.
5. Only then switch the apps to the branch, in step 7. The old deployments' URL still reaches the
   previous branch: once its hashes are exported, reset its password too, so nothing keeps
   serving from it.

#### Secrets on the command line

A value typed as an argument lands in the shell history, and an argument is visible to every
local user in `ps` while the command runs. Keep secrets out of both:

- Read a secret without echo and export it: `read -rs VERCEL_TOKEN && export VERCEL_TOKEN`
  (the same for `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`, `PGPASSWORD` and `NATS_TOKEN`). The pinned
  Vercel CLI (`vercel@66.6.0`) reads `VERCEL_TOKEN` from the environment, so the commands above
  pass no `--token`.
- Give psql and the worker scripts a password-free URL in `DATABASE_URL`
  (`postgresql://<role>@<host>/<database>?sslmode=require`) and the password in `PGPASSWORD`:
  psql (libpq) and the scripts' `pg` driver both read it.
- `fly secrets import --stage` and `gh secret set <name>` read the value from standard input, and
  `vercel env add` prompts for it, so no URL goes on the command line.

#### Known limits (ticket 94)

[Ticket 94](../../issues/94-point-in-time-restore-recovery-for-every-consumer.md) owns these:

- the stream-coverage check in step 3 compares timestamps (`first_ts`); it cannot prove, by event
  id, that the stream still holds every `PUBLISHED` event of the window;
- a missing `TICKETARENA` stream (total broker loss) has no bootstrap order here (create the
  stream and the durables, check them, then run the replays);
- `outbox:republish` refuses a `--from` past the 14-day boundary instead of applying the boundary
  itself in the same run and reporting the rows it left out;
- only the two reset consumers are replayed in detail here; the other durables get the plain
  per-consumer replay above, with their effects outside the database not analysed;
- an undecided intake row older than the 14-day window gets no recorded `expired` decision;
- a replay mails again a reset link older than its 30-minute token TTL;
- a password changed or reset after the restore point comes back as the previous one. The
  restored database records no time of a password write (`passwordChangedXid` is a transaction
  id, and a change after the restore point left no trace in it), so it cannot even list those
  users; the [manual step](#between-steps-6-and-7-the-revived-password-hashes) compares the hashes
  with the pre-restore branch, and finds nothing without one. Automating this is ticket 94's.

## 3. Beyond the stream: re-publish from the outbox

Use the outbox when the messages are no longer in the stream: the NATS volume was lost (single-node
disk loss), or a consumer is further behind than the 7-day `max_age`.

```bash
pnpm --filter @ticketarena/worker outbox:republish \
  --service <booking|payment|notification|identity> --from <ISO time> --to <ISO time> \
  --operator <your name> --reason "<what happened>"
```

The range is on `publishedAt`, the time the message entered the stream (`from` inclusive, `to`
exclusive). Choose it to cover the lost window, for example from the last good volume snapshot until
now. `--from` must lie in the **replay window**: no earlier than 14 days before now. Only inside it
does every consumer still hold the `processed_messages` rows that deduplicate a re-published event.
An earlier `--from` is refused (exit 1, nothing changed), and the error names the window's start to
pass instead. This holds even for a row that is still in the outbox because it has history: that row
is kept for its audit, not for replay. Run it once per service whose outbox published in the window. The relays then publish the rows
again in their per-aggregate order, **under their original ids**. A consumer that already processed an
event deduplicates it, and one that never saw it applies it. For each row the script:

- moves only `PUBLISHED` rows to `PENDING`. A `PENDING` row is already on its way. A `FAILED` row is
  never touched: it goes back only through the audited requeue ([runbook](failed-outbox-event.md));
- clears `publishedAt` and resets `permanentFailures` to 0, as a requeue does, and keeps `attempts`,
  `lastError` and the payload;
- appends a `PUBLISHED` -> `PENDING` entry with your name and reason to `outbox_event_history`, in
  the same transaction.

An empty range, a range starting before the replay window, a missing operator or a missing reason is
refused (exit 1, nothing changed). The script prints the number of rows it moved. It is safe to run
while the worker's retention job runs: a row the job had selected but that the script moved to
`PENDING` first is kept, with its new history entry.

After broker data loss the stream's durables are gone with it, and the recreation script has no
stream to read. Start the worker: `ensureTopology()` declares the empty stream again, and each
consumer's subscribe creates its durable from the stream's first message (rule 3 on an empty
stream). Then run `outbox:republish`, so the re-published messages reach every consumer.

## The 14-day limit

The worker's retention job (hourly) deletes outbox rows that were `PUBLISHED` more than **14 days**
ago, and `processed_messages` rows older than 14 days. Both are kept longer than the stream's 7 days,
so recovery can always reach past the stream. **Events published more than 14 days ago cannot be
recovered automatically**, and `outbox:republish` refuses a `--from` before that. Their outbox rows
are gone, or kept only for their audit, and replaying them would no longer be deduplicated by
`processed_messages`. The retention job never deletes a `PENDING` row, a `FAILED`
row, a row with `outbox_event_history` (so a re-published row keeps its audit), or an
`unknown_order` refund request whose orphan refund obligation does not exist yet.

A replay can deliver old `order.placed` events. Payment skips any whose `paymentDeadline` has passed
at processing time: it acks and logs `order.placed skipped: its payment deadline has passed`, and
captures nothing. That order is expired by the sweeper as usual.

## Confirm

- The script printed the rule and start you expected.
- The consumer catches up: `nats consumer info TICKETARENA <name>` shows `num_pending` falling to 0.
- Each replayed event has exactly one `processed_messages` row per consumer (`messageId = <envelope id>`),
  and the worker logs `duplicate message skipped` for the deduplicated ones.

## Never

- **Never pick a start time or sequence by hand** (`nats consumer add --deliver <time>`). An arbitrary
  start can skip unprocessed messages. Use the script.
- **Never delete `processed_messages` rows by hand**: a replay would apply those events twice.
- **Never re-insert an outbox row under a new id**: consumers deduplicate on the original id.
