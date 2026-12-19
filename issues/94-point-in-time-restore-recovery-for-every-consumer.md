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
  88's runbook has a manual step for this (compare `identity.users."passwordHash"` by id with the
  pre-restore branch and write each newer hash back); automate this, finding the users from the
  discarded history where it is still available and writing back their hash or forcing each of
  them to reset.

Context: PR #48 review threads on ADR 0033 and consumer-recovery.md (ticket 88, rounds 9-11).

**Blocked by:** 88

**Status:** ready-for-human

- [ ] A coverage check run against a stream missing the newest published events of a window reports them by event id, and a republish of that window makes the check pass
- [ ] On a deleted `TICKETARENA` stream, the worker's startup followed by the documented recovery commands recreates the stream and every durable, and the replays then deliver each pending event once
- [ ] `outbox:republish` with a `--from` older than the 14-day boundary republishes the rows inside the boundary in the same run and lists the rows it left out
- [ ] After a simulated restore that loses receipts for every consumer, the documented replays leave each consumer's effects applied exactly once
- [ ] An undecided password-reset intake row older than the republish window is decided `expired` by the documented tool, with no link
- [ ] A replayed `user.password_reset_requested` event older than 30 minutes sends no mail
- [ ] After a simulated restore that loses a password change, the documented tool names that user from the discarded history, and the user must reset before signing in with the restored password

**Documentation deliverable (reviewed, not test-verified):** `docs/messaging/consumer-recovery.md`
has one point-in-time-restore section covering every consumer, ADR 0033's restore notes point to
it, and the manual coverage comparison added in ticket 88 is replaced by the check.
