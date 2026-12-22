# 94: Point-in-time restore recovery for every consumer

**What to build:** After a point-in-time restore of Postgres (or a Neon branch switch), and after a
loss or restore of the JetStream volume, an operator brings every consumer whose receipts and
effects live in the restored database back to a state where each event is handled once. Ticket 88
ships no point-in-time restore procedure. Its docs say: "Point-in-time restore of the identity
database is not supported until ticket 94 is closed; do not start one". The `identity` schema shares
the one Postgres database with every other schema, so until this ticket lands no point-in-time
restore of production Postgres is supported. Ticket 88 ships only tested building blocks:
`restore-invalidate-reset-tokens.sql`, `restore-revoke-sessions.sql` and
`logical-restore-reset-requests.sql` (`packages/db/prisma/runbooks/`, tested through real psql in
`packages/db/src/logical-restore-runbook.test.ts`), and a reset consumer that decides a replayed
request once. This ticket writes the supported procedure and the tooling it needs:

- A coverage check proves, by event id, that the stream still holds every outbox event the
  restored database has marked `PUBLISHED` within the republish window. It does not rely on the
  stream's first timestamp alone, because a restored older volume keeps its start but loses its
  end. Any gap gets the audited outbox republish.
- The procedure handles a missing `TICKETARENA` stream (total broker loss) with its own bootstrap
  order. The worker creates the stream and the durables, then they are checked, then the recovery
  replays run.
- The republish applies the 14-day boundary itself, in the same run. It reports which rows fell
  outside the boundary, instead of refusing an operator-supplied `--from` that a fresh clock has
  just moved past.
- Every durable that writes to the restored database is replayed with `--ignore-ack-floor`, not
  only the reset ones.
- Undecided password-reset intake rows older than the republish window get a recorded `expired`
  decision.
- During a replay, a reset mail older than its token TTL (30 minutes) is skipped.
- A restore brings back the password hash a reset or change replaced after the restore point, so
  those users have their previous password again. The restored database records no time of a
  password write and no trace of a change after the restore point, so it cannot name them. The
  draft procedure below tried to rule such a write out from the web app's logs; a missing log line
  proves nothing (requirement 1 below). Build the recovery: find the users from the discarded
  history where it is still available (the pre-restore branch: the one production ran on before a
  branch switch, or Neon's `_old_` backup branch after an in-place restore), and write back their
  newer hash or force each of them to reset. A transfer of hashes from the pre-restore branch must:
  - use separate credentials for the source and the target, so a mix-up cannot write to the source
    or read the target as the source;
  - freeze the source branch against writes before the export (a write after it would be lost);
  - import only after a verified export (the export exited 0 and holds every user row of the
    source), never from a partial or stale file;
  - write the export to a fresh temporary file only the operator can read, and delete it on every
    exit path.
- A restore whose restore point predates ticket 88's schema (no
  `20261218200000_identity_reset_request_snapshot` migration): check it before stopping anything
  (and that the recovery checkout has the runbooks and reset consumers), and define the recovery
  across that boundary.

**Why it is urgent:** until this ticket is closed there is no supported way to restore production
Postgres to a point in time. Prioritise it accordingly.

## Requirements from the PR #48 review (Codex, round 12)

These are the open points the draft procedure below did not close. The supported procedure must
meet each one.

1. **Password writes from the committed database state, not logs.** An empty Vercel-log search
   does not prove that no password was written after the restore point: a line can be dropped,
   never received, or not shown yet (ingestion delay), and retention may not reach back. The check
   must be derived from the committed state of the database (for example from the pre-restore
   branch's `passwordChangedXid` and its transaction history against the restore point), not from
   logs.
2. **Every mandatory command must succeed before the apps reopen, and a back-out only goes to a
   proven pre-restore state.** Every mandatory SQL and consumer command (the restore runbooks with
   their checks, the republish with its check, each `consumer:recover`), not only the republish,
   must exit 0 and pass its check before any app points at the restored database; any failure
   keeps the apps off. A back-out may only switch to a state proven to be the pre-restore one. The
   token and session checks do not prove that: they say nothing about the backup branch's time or
   its password state.
3. **Neon keeps authenticated connections after a password change.** Rotating the role's password
   does not end connections that authenticated before it. Terminate every earlier connection
   (`pg_terminate_backend` on the role's sessions) after the rotation, and use the real shutdown
   time (when the last earlier connection was gone) as the bound of the final check, not the
   rotation time.
4. **The `--from` margin.** The draft clamp (no earlier than now minus 14 days plus 5 minutes)
   skips the first 5 minutes of the 14-day window, and the `unmoved_rows` check uses the same
   raised bound, so it cannot see the skipped rows. Either stop when a row lies in the skipped
   minutes, or report the skipped resets (which have expired long ago) by id.

## Intent log line and its test (removed from ticket 88)

The draft procedure searched the web logs for a password write. Ticket 88 had added, and then
removed with the procedure:

- A `password write committing` line (`logger.info({ userId }, "password write committing")`,
  userId only), logged inside the reset's and the change's transaction as its last step before the
  commit, so a function killed between the commit and its `password reset` / `password changed`
  line still left a trace. The `password changed` line was also moved before the reservation's
  `settle` for the same reason; ticket 88 logs it after `settle` again.
- Its test (`apps/web/src/server/routers/password-reset.test.ts`): the test logger ran a hook
  synchronously at the `password write committing` line, and the hook read the user's password
  hash through a separate connection, in a child process (`spawnSync` of `node -e` with `pg`, so
  the event loop is blocked and the transaction cannot commit before the read). The read had to
  return the old hash at the intent line for both a change and a reset, and the log had to hold, in
  order, `password write committing`, `password changed`, `password write committing`,
  `password reset`, each with `{ userId }` only.
- Why a log line alone is not proof: a missing line rules nothing out (dropped or delayed lines,
  short retention), and a present intent line may belong to a transaction that rolled back. Use it,
  if at all, only as a hint next to the database-derived check of requirement 1.

## Draft procedure from PR #48 (not supported, starting point)

Condensed from `docs/messaging/consumer-recovery.md` as it stood at PR #48's round 12
(commit 9e460cb). It is **not** a supported procedure: the requirements above are open. It keeps
every stop rule and back-out idea so the supported one can start from it.

> **Do not run: not supported; the log-based stop rules are void, see requirement 1.**

**Scope.** It recovered only the password reset chain in detail: `identity-password-reset-request`
(a request recorded before the restore point and decided after it is left undecided) and
`notification-password-reset` (a link issued before the restore point and mailed after it is left
unmailed). Every other durable (`payment`, `payment-refund`, `booking-saga`,
`booking-saga-failed`, `booking-saga-refunded`, `notification`, `notification-cancelled`,
`notification-expired`, `notification-refund-requested`, `notification-refunded`,
`notification-verification`) only got the plain `consumer:recover --consumer <name>
--ignore-ack-floor` replay with the worker stopped; their effects outside the database (a payment
provider call, a mail sent twice) were not analysed.

**Recovery checkout.** Every step ran from a checkout of ticket 88's commit or later, with
`DATABASE_URL` (direct, password-free), `NATS_URL`, `NATS_TOKEN` and `PGPASSWORD` read without echo
(`read -rs X && export X`); `fly secrets import --stage`, `gh secret set` and `vercel env add` read
values from stdin; the pinned Vercel CLI (`vercel@66.6.0`) read `VERCEL_TOKEN` from the environment,
so no secret went on a command line.

**Pre-check, before stopping anything.** Any failure: stop here, production untouched.

- The checkout has the runbooks and the reset consumers (`test -f` on both restore runbooks,
  `grep -q 'consumer: "…"' apps/worker/src/consumers.ts` for both consumers, prints `ok`).
- The restore point's schema has the snapshot migration: on the database about to be restored,
  `SELECT finished_at FROM "_prisma_migrations" WHERE migration_name = '20261218200000_identity_reset_request_snapshot' AND finished_at IS NOT NULL AND rolled_back_at IS NULL;`
  returns one row earlier than the restore point.
- The `TICKETARENA` stream exists (`nats stream info TICKETARENA --json`).
- No password write since the restore point, as far as the logs tell: Vercel logs of all the
  project's deployments reach back to the restore point and hold no web-logger (`"name":"web"`)
  line with exactly `"msg":"password write committing"`, `"msg":"password reset"` or
  `"msg":"password changed"` (searched with the quotes, since bare fragments match
  `password reset request recorded` and `sign-in refused: the password changed meanwhile`). A
  restore point older than the retained logs always stopped here. Requirement 1 replaces this.

**Step 1: freeze deploys and take both apps off the database, before the restore or the switch.**

- `gh workflow disable Deploy`, then prove that no Deploy run is unfinished with the deploy-freeze
  block of step 1 in `docs/operations/deployment.md` ("Taking the apps off the database for a
  logical restore"), which lists every run of the disabled workflow in one paginated listing with
  no status filter and passes only when every run has completed.
- Worker: `fly scale count 0 --app ticketarena-worker`.
- Web app (no maintenance mode, no scale-to-zero): from the commit of the current production
  deployment, checked out in a separate worktree (`git worktree add ../ticketarena-production-web
  <commit>`) so the recovery checkout never changes, run the deploy workflow's install steps
  (`pnpm install --frozen-lockfile`, `npm install --global vercel@66.6.0`), then
  `vercel env rm DATABASE_URL production --yes`, `vercel pull --yes --environment=production`,
  `vercel build --prod`, `vercel deploy --prebuilt --prod`. Done when a database request fails
  with an error naming `DATABASE_URL`. Limits: unverified on a deployment; earlier deployments keep
  their variables at their own URLs unless Deployment Protection covers them; Skew Protection can
  route old browsers to the previous deployment. Where those cannot be ruled out, use the safe
  variant.
- **Cleanup rule, on every exit path** (success, the re-check's undo, the back-out):
  `rm -rf ../ticketarena-production-web/.vercel && git worktree remove ../ticketarena-production-web`
  (the pulled `.vercel/` holds the production env file; never `--force` without looking at
  `git -C ../ticketarena-production-web status`).
- **Re-check immediately before the restore:** wait 5 minutes after the deploy (log ingestion
  delay), search the logs again from where the pre-check stopped up to now for the same three
  lines, and run `nats stream info TICKETARENA --json` again. A line or a missing stream: stop
  before the restore, undo step 1 (worker back to 1, web `vercel env add` and the deploy commands,
  `gh workflow enable Deploy`), clean up.
- Only then restore in place, or create the branch (and point no app at it before step 7).

**Safe variant (a branch with a new password).** For when earlier deployments or Skew Protection
cannot be ruled out: after step 1, reset the role's password on the branch production runs on and
check the old one is refused (`psql … -X -c 'SELECT 1'` with the old `PGPASSWORD` fails); re-check
the logs with the wait counted from that rotation and the window running up to it; restore into a
new branch, reset the role's password there too (Neon keeps it in the catalog, so a restore can
bring back an old one) and check the old one is refused; run steps 2 to 6 on the new branch; switch
the apps in step 7. Requirement 3 applies: earlier connections survive the rotation.

**Step 2: end revived links and sessions.** Run `restore-invalidate-reset-tokens.sql` and
`restore-revoke-sessions.sql` with `psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f …`; go on only when
both exit 0 and `usable_reset_tokens` and `live_user_sessions` both return 0. The draft had no
stop here because it relied on the rejected log check to rule out a password write after the
restore point; the supported procedure must rule that out from the committed database state
(requirement 1) before this step, or stop here.

**Step 3: find the re-publish window.** On the restored database, the earliest `publishedAt` (as
UTC instants) inside the last 14 days of a `PUBLISHED` `user.password_reset_request_received` row
with no decision and no token, and of a `PUBLISHED` `user.password_reset_requested` row with no
`SENT` record under `event:<id>` in `notification.notifications`. `--from` is the earlier one minus
10 minutes (the relay stamps `publishedAt` after the broker stored the message), clamped to no
earlier than now minus 14 days plus 5 minutes, computed immediately before step 4 (requirement 4).
Both null: nothing to re-publish. `state.first_ts` is a hint only and never skips step 4. A `FAILED`
row of either type goes back through `outbox:requeue --service identity --id <id> --operator …
--reason …`.

**Step 4: always re-publish the window.**
`outbox:republish --service identity --from <step 3> --to <now> --operator … --reason "point-in-time restore: stream gap"`,
then go on only when it exited 0 and `unmoved_rows` (rows of both types still `PUBLISHED` from the
same `--from`) returns 0. If the script refuses `--from` as past the 14-day window: stop, never retry
with the start the error names (the next run reads a fresh clock). This was the only stop after the
restore; it **backed out** to the pre-restore state: after a branch switch, the previous branch;
after an in-place restore, Neon's automatic backup branch (check its time), or as an unverified
fallback a second restore to just before this one; run both restore runbooks with their checks on
the back-out database before any app points at it; point the apps back (step 7's commands, skip
steps 5 and 6), `gh workflow enable Deploy`, clean up. Any other failure: fix and rerun step 4 with
a fresh `--from`, or back out. Requirement 2 applies: every step's failure must keep the apps off,
and the back-out target must be proven. Beyond the 14 days nothing was re-published: such an intake
row belongs to a request that expired long ago (a later delivery is decided `expired`), and no tool
records its decision yet.

**Steps 5 and 6: replay both reset consumers**, in either order:
`consumer:recover --consumer identity-password-reset-request --ignore-ack-floor` and
`consumer:recover --consumer notification-password-reset --ignore-ack-floor` (rule 2: the first
message with no restored `processed_messages` row). A replayed mail of a link issued before the
restore point carries a link step 2 invalidated; one whose issuing decision the restore lost
carries a link whose token is gone; both are refused (`TOKEN_INVALID`), and a request decided again
inside its 30 minutes gets a new link. Notification does not check expiry, so expect repeat mails
of expired and dead links; decide whether to tell the users.

**Step 7: worker first, then web, then deploys.** After a branch switch, point both apps at the
branch first (`fly secrets import --app ticketarena-worker --stage` with the direct URL, then
`fly secrets deploy`; `gh secret set DATABASE_URL_UNPOOLED`). `fly scale count 1 --app
ticketarena-worker`, wait for `worker listening` and for the replays to catch up; then from the
worktree `vercel env add DATABASE_URL production` (pooled URL) and the three deploy commands, check
sign-in, clean up; then `gh workflow enable Deploy` (run Deploy by hand if `main` moved). The worker
goes first so the replays settle on a database no user writes.

**Blocked by:** 88

**Status:** ready-for-human

- [ ] A coverage check run against a stream missing the newest published events of a window reports them by event id, and a republish of that window makes the check pass
- [ ] On a deleted `TICKETARENA` stream, the worker's startup followed by the documented recovery commands recreates the stream and every durable, and the replays then deliver each pending event once
- [ ] `outbox:republish` with a `--from` older than the 14-day boundary republishes the rows inside the boundary in the same run and lists the rows it left out
- [ ] A republish window whose start falls in the first minutes of the 14-day window either stops or lists by id every reset row the start skipped, and its unmoved-rows check covers the whole window it reports
- [ ] After a simulated restore that loses receipts for every consumer, the documented replays leave each consumer's effects applied exactly once
- [ ] An undecided password-reset intake row older than the republish window is decided `expired` by the documented tool, with no link
- [ ] A replayed `user.password_reset_requested` event older than 30 minutes sends no mail
- [ ] After a simulated restore that loses a password change, the documented tool names that user from the discarded history, and the user must reset before signing in with the restored password
- [ ] The check for a password written after the restore point reads the committed database state: it reports a change committed after the restore point when no log line exists for it
- [ ] A restore to a point that predates the `20261218200000_identity_reset_request_snapshot` migration follows the documented recovery and ends with every reset request decided once, no link issued for an account the request could not see, and every reset link and session from before the restore unusable
- [ ] A hash transfer from the pre-restore branch uses separate source and target credentials, refuses to export from a source not frozen against writes, imports nothing when the export failed or is incomplete, and leaves no export file behind on success or failure
- [ ] The recovery tool keeps the apps off the restored database when any mandatory SQL or consumer command fails, and refuses a back-out target it cannot prove to be the pre-restore state
- [ ] After a password rotation, the tool terminates every connection of the role that authenticated before it and uses the time the last one ended as the bound of its final check

**Documentation deliverable (reviewed, not test-verified):** write the supported point-in-time
restore procedure in `docs/messaging/consumer-recovery.md`, one section covering every consumer,
replacing ticket 88's "not supported until ticket 94 is closed" statement there and in ADR 0033,
`docs/database/index.md` and `docs/operations/deployment.md`, with ADR 0033's restore notes pointing
to it.
