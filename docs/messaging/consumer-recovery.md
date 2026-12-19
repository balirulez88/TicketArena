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
is a separate follow-up. The case documented here in detail is the password reset chain
([ADR 0033](../adr/0033-identity-reset-intake-runs-in-the-worker.md)): Identity's reset consumer,
where the restore leaves a request recorded before the restore point and decided after it
undecided, and the reset mail consumer behind it, where the restore leaves a link issued before the
restore point and mailed after it unmailed. Before the worker runs on the restored database, from
the repository root with the variables of section 2 (Recreate the consumer):

1. **Stop the worker:** `fly scale count 0 --app ticketarena-worker`.
2. **Check that the stream still covers every undecided request and every unmailed link.** The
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
   covered by "Beyond the 14 days" in step 3. Take the earlier of the two values, and the stream's
   first retained message: `nats stream info TICKETARENA --json`, fields `state.first_seq` and
   `state.first_ts`. The stream covers both when both values are null, or when `first_ts` is
   earlier than the earlier value by at least 10 minutes (the relay sets `publishedAt` on the
   worker's clock, after the broker stored the message). A `PENDING` row needs no check: the relay
   publishes it when the worker starts. A `FAILED` row of either event type
   (`SELECT "id", "eventType" FROM "identity"."outbox_events" WHERE "status" = 'FAILED' AND "eventType" IN ('user.password_reset_request_received', 'user.password_reset_requested');`)
   is never re-published by step 3: send each one back through the
   [FAILED-outbox runbook](failed-outbox-event.md#4-requeue), once its cause is fixed:
   `pnpm --filter @ticketarena/worker outbox:requeue --service identity --id <outbox id> --operator <your name> --reason "<what you fixed>"`.
   Otherwise there is a gap: go to step 3, else skip it.
3. **Close a gap from the outbox** ([section 3](#3-beyond-the-stream-re-publish-from-the-outbox)):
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
   logical-restore runbook also freezes the account xids, which is wrong here; do not use it); a
   tool for a clean undecided count is a follow-up.
4. **Replay the reset consumer:**
   `pnpm --filter @ticketarena/worker consumer:recover --consumer identity-password-reset-request --ignore-ack-floor`.
   Rule 2 scans the whole retained stream and starts at the first request with no row in the
   restored `processed_messages`, which is at or before every request the restore lost. The script
   takes no start time; the scan reaches further back than the 30 minutes (plus a margin) before
   the restore point that would be enough, since an older request is decided `expired` anyway.
5. **Replay the reset mail consumer:**
   `pnpm --filter @ticketarena/worker consumer:recover --consumer notification-password-reset --ignore-ack-floor`.
   A request decided `issued` before the restore point and mailed after it has its decision, its
   token and its `user.password_reset_requested` outbox row back, but no notification record and
   no Notification receipt; step 4 skips the request by its decision and writes no new mail event,
   and the broker keeps Notification's ack. The scan starts at the first mail event with no row in
   the restored `notification` `processed_messages`. Notification is idempotent on that receipt and
   on its record per event and channel (`event:<event id>`, a `SENT` record is never sent again),
   so a mail the restored database had recorded is not sent again, and one it had not is sent
   once. A mail sent after the restore point is sent a second time, with the same link: its token
   is the restored one. The stream also holds mail events whose issuing decision the restore lost
   (decided after the restore point); they are delivered too, and their link is refused at
   redemption (its token is gone, `TOKEN_INVALID`), while step 4 decides their request again and
   mails a new link if it is still inside its 30 minutes. No password can be changed with the dead
   link. Steps 4 and 5 may run in either order. **Expect repeat mails:** Notification does not
   check a link's expiry, so this replay (and a step 3 re-publish) mails again every reset link of
   the retained window it has no receipt for, including links that expired long ago and dead links
   of decisions the restore lost. None of them can change a password, but users may be confused or
   alarmed; decide whether to tell the affected users (the addresses are the `recipient` of the
   `password-reset` records sent after the worker starts). Follow-up: skip a reset mail older than
   its token TTL (30 minutes) during a replay.
6. **Start the worker:** `fly scale count 1 --app ticketarena-worker`.

Each replayed request meets the restored database: one already decided is skipped by its
`processed_messages` row, or by its decision or its token (`issued`) where the row is gone; one
whose intake row is there and that has no decision is decided normally, expiry first; one whose
intake row is missing (recorded in the discarded history) is decided `expired`.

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
