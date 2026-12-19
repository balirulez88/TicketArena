# 94: Point-in-time restore recovery for every consumer

**What to build:** After a point-in-time restore of Postgres (or a Neon branch switch), and after a
loss or restore of the JetStream volume, an operator brings every consumer whose receipts and
effects live in the restored database back to a state where each event is handled once. Today
`docs/messaging/consumer-recovery.md` details this only for the two password-reset consumers
(ticket 88), and its stream-coverage check is a manual timestamp comparison that cannot prove the
stream still holds every needed event. This ticket turns the procedure into tooling:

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
  password write and no trace of a change after the restore point, so it cannot name them. Ticket
  88's runbook checks the web app's logs for a password write since the restore point (the exact
  `password write committing`, `password reset` and `password changed` lines) before stopping
  anything, and again just before the restore, and stops when one may have happened. A missing
  line cannot rule out a write in every failure mode (a log line Vercel dropped or never
  received, or one its log view did not show yet because of its ingestion delay, which the
  runbook's 5-minute wait before the re-check narrows but cannot close), so that check leaves a residual risk this recovery must close.
  Build the recovery: find the users from the discarded history where it is still available (the
  pre-restore branch: the one production ran on before a branch switch, or Neon's `_old_` backup
  branch after an in-place restore), and write back their newer hash or force each of them to
  reset. A transfer of hashes from the pre-restore branch must:
  - use separate credentials for the source and the target, so a mix-up cannot write to the source
    or read the target as the source;
  - freeze the source branch against writes before the export (a write after it would be lost);
  - import only after a verified export (the export exited 0 and holds every user row of the
    source), never from a partial or stale file;
  - write the export to a fresh temporary file only the operator can read, and delete it on every
    exit path.
- A restore whose restore point predates ticket 88's schema (no
  `20261218200000_identity_reset_request_snapshot` migration): ticket 88's runbook checks this
  (and that its recovery checkout has the runbooks and reset consumers) before stopping anything,
  and stops; define the recovery across that boundary.

**Why it is urgent:** Vercel keeps the web app's runtime logs only for a short time. Ticket 88's
runbook needs them to reach back to the restore point, so for any restore point older than the
retained logs it stops before anything is stopped: production stays as it is, and there is no way
to restore it until this ticket lands. Prioritise it accordingly.

Context: PR #48 review threads on ADR 0033 and consumer-recovery.md (ticket 88, rounds 9-12). Where
ticket 88's runbook cannot go on safely (a restore point before its schema, a missing stream, a
window past the 14-day boundary, a password that may have changed after the restore point, web logs
that do not reach back to the restore point) it stops and points here: before anything is stopped
or restored wherever those facts are known in advance, and after the restore only on a refused
republish window, where it backs out to the pre-restore state.

**Blocked by:** 88

**Status:** ready-for-human

- [ ] A coverage check run against a stream missing the newest published events of a window reports them by event id, and a republish of that window makes the check pass
- [ ] On a deleted `TICKETARENA` stream, the worker's startup followed by the documented recovery commands recreates the stream and every durable, and the replays then deliver each pending event once
- [ ] `outbox:republish` with a `--from` older than the 14-day boundary republishes the rows inside the boundary in the same run and lists the rows it left out
- [ ] After a simulated restore that loses receipts for every consumer, the documented replays leave each consumer's effects applied exactly once
- [ ] An undecided password-reset intake row older than the republish window is decided `expired` by the documented tool, with no link
- [ ] A replayed `user.password_reset_requested` event older than 30 minutes sends no mail
- [ ] After a simulated restore that loses a password change, the documented tool names that user from the discarded history, and the user must reset before signing in with the restored password
- [ ] A restore to a point that predates the `20261218200000_identity_reset_request_snapshot` migration follows the documented recovery and ends with every reset request decided once, no link issued for an account the request could not see, and every reset link and session from before the restore unusable
- [ ] A hash transfer from the pre-restore branch uses separate source and target credentials, refuses to export from a source not frozen against writes, imports nothing when the export failed or is incomplete, and leaves no export file behind on success or failure

**Documentation deliverable (reviewed, not test-verified):** `docs/messaging/consumer-recovery.md`
has one point-in-time-restore section covering every consumer, ADR 0033's restore notes point to
it, and ticket 88's always-republish rule is replaced with the event-id coverage check.
