import { randomUUID } from "node:crypto";
import {
  causedBy,
  type ReceivedPasswordResetRequestPayload,
  type UserPasswordResetRequestedPayload,
} from "@ticketarena/contracts";
import type { TransactionClient } from "@ticketarena/db";
import { z } from "zod";
import type { DatabaseClock } from "./database-clock";
import { hashSessionToken, lockUser, newSessionToken } from "./tokens";

/** A reset link works this long after its request was made (spec: password reset). */
export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;

/** The mail of a reset link, for the Notification service. */
export const PASSWORD_RESET_REQUESTED = "user.password_reset_requested";

/**
 * A reset request as the web app recorded it, before anyone looked for the account: the same event
 * for every address, known or not, so the request's answer and timing tell nothing about it.
 */
export const PASSWORD_RESET_REQUEST_RECEIVED = "user.password_reset_request_received";

/** The fields of a `user.password_reset_request_received` envelope the issuing step reads. */
export interface ReceivedResetRequest {
  readonly id: string;
  /**
   * When the web app recorded the request, read from Postgres's clock (`DatabaseClock`): its link
   * expires 30 minutes after it.
   */
  readonly occurredAt: string;
  readonly correlationId: string;
  /**
   * `snapshot`, the request snapshot, tells which registrations and password writes had committed
   * when the request was recorded; a request recorded before it existed has none and gets no link.
   */
  readonly payload: ReceivedPasswordResetRequestPayload;
}

/** A request's one final decision, recorded once in `password_reset_request_decisions`. */
export const resetRequestDecisionSchema = z.enum([
  "issued",
  "no_account",
  "password_changed",
  "expired",
]);

export type ResetRequestDecision = z.infer<typeof resetRequestDecisionSchema>;

/** Why a request issued no link. */
export type LinklessResetOutcome = Exclude<ResetRequestDecision, "issued">;

/** What one delivery of a request did; never the address, the token or the link. */
export type ResetRequestOutcome =
  | { readonly kind: "issued"; readonly userId: string }
  | { readonly kind: "already_decided"; readonly decision: ResetRequestDecision }
  | { readonly kind: LinklessResetOutcome };

/**
 * Decides a received reset request inside the caller's transaction, as of the request rather than
 * of when it is processed:
 *
 * - `expired`: the request's 30 minutes are over; a link always expires 30 minutes after its
 *   request, never later, however late it is processed. Checked before the account, so a request
 *   processed late (a replay included) is `expired` whatever the account looks like now. A request
 *   recorded before the request snapshot existed is decided `expired` too, as nothing tells what had
 *   committed when it was made, and so is one whose intake outbox row is not in this database (a
 *   request from a history a point-in-time restore discarded), whose snapshot's transaction ids
 *   this history may have given to other writes;
 * - `no_account`: no account had the address when the request was recorded (none now, or one whose
 *   registration had not committed then), so registering the address later never earns that request
 *   a link;
 * - `password_changed`: the password was reset or changed by a transaction that had not committed
 *   when the request was recorded; that write ended every link of the user, so the request must not
 *   hand out a new one;
 * - `issued`: the user's new reset token and the mail's `user.password_reset_requested` event.
 *
 * "Committed when the request was recorded" is Postgres's own visibility: the account write xids
 * (`users.createdXid`, `users.passwordChangedXid`) checked against the request snapshot with
 * `pg_visible_in_snapshot`. A writer still running at the snapshot or started after it is not
 * visible, whenever it commits, so the intake never waits for one. Only the 30 minutes are times, on
 * Postgres's clock (`clock`), so no instance's clock skew moves them.
 *
 * One transaction decides each request, once. It first claims the request with a transaction-scoped
 * advisory lock on its id, so a concurrent delivery (under any message id) waits for this one to
 * commit or roll back, then reads the request's decision and, when there is one, returns it and
 * writes nothing. Otherwise it writes exactly one `password_reset_request_decisions` row (with the
 * token and the outbox row when `issued`) before committing. The row's primary key is the final
 * guarantee: two decisions of one request can never both commit. An issued request's token (whose id
 * is the request's) counts as its `issued` decision too, so a replay after retention pruned the
 * decision row stays issued.
 */
export async function issueRequestedResetLink(
  tx: TransactionClient,
  request: ReceivedResetRequest,
  clock: DatabaseClock,
): Promise<ResetRequestOutcome> {
  // Lock order: the request's claim, then the user's row (`lockUser`). Nothing that takes a user
  // lock takes a request's claim, so the two never wait on each other in the opposite order.
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${`password_reset_request:${request.id}`}, 0))`;
  const decided = await tx.passwordResetRequestDecision.findUnique({
    where: { requestId: request.id },
    select: { outcome: true },
  });
  if (decided !== null) {
    return {
      kind: "already_decided",
      decision: resetRequestDecisionSchema.parse(decided.outcome),
    };
  }
  // An issued request's token carries its id and outlives the decision row: the retention job
  // prunes decisions 14 days on, tokens only with their user. `outbox:republish` can replay the
  // request under its id after that, and it must not then be decided again as `expired`.
  const issuedToken = await tx.passwordResetToken.findUnique({
    where: { id: request.id },
    select: { id: true },
  });
  if (issuedToken !== null) {
    return { kind: "already_decided", decision: "issued" };
  }
  // The snapshot's transaction ids mean something only in the database history that assigned them.
  // A point-in-time restore starts a new history in which an id past the restore point may belong
  // to another write, while the stream, stored apart, still holds requests from the discarded one.
  // The intake wrote this outbox row in the snapshot's own transaction, so a row found here proves
  // that transaction is part of this history. A missing row means a discarded history, or a row
  // pruned 14 days after it was published, long past the request's 30 minutes: either way the
  // request issues no link and is recorded `expired` (the user asks again).
  const intake = await tx.identityOutboxEvent.findFirst({
    where: { id: request.id, eventType: PASSWORD_RESET_REQUEST_RECEIVED },
    select: { id: true },
  });
  if (intake === null) {
    return decideWithoutLink(tx, request.id, "expired", await clock(tx));
  }
  const { snapshot } = request.payload;
  if (snapshot === undefined) {
    // Recorded before the deploy that added the snapshot: nothing tells which account changes had
    // committed when it was made, so it must not issue a link. Deciding it `expired` (the user asks
    // again) instead of dead-lettering it leaves the request with one final decision (ADR 0033).
    return decideWithoutLink(tx, request.id, "expired", await clock(tx));
  }
  const user = await tx.user.findUnique({
    where: { email: request.payload.email },
    select: { id: true, email: true },
  });
  // A user deleted since the read has no row to lock. Under the lock, which every reset and password
  // change holds while it writes `passwordChangedXid`, the account row is final until this commits.
  const locked = user !== null && (await lockUser(tx, user.id)) !== undefined;
  // Read after the locks, so the wait for them counts against the request's window; and checked
  // before the account, so a late request or a replay is `expired`, as documented, whatever the
  // account's state now.
  const at = await clock(tx);
  const expiresAt = new Date(new Date(request.occurredAt).getTime() + PASSWORD_RESET_TTL_MS);
  if (at >= expiresAt) {
    return decideWithoutLink(tx, request.id, "expired", at);
  }
  if (user === null || !locked) {
    return decideWithoutLink(tx, request.id, "no_account", at);
  }
  const visibility = await visibleAtRequest(tx, user.id, snapshot);
  if (!visibility.registered) {
    return decideWithoutLink(tx, request.id, "no_account", at);
  }
  if (!visibility.passwordUnchanged) {
    return decideWithoutLink(tx, request.id, "password_changed", at);
  }
  await tx.passwordResetRequestDecision.create({
    data: { requestId: request.id, outcome: "issued", decidedAt: at },
  });
  const token = newSessionToken();
  await tx.passwordResetToken.create({
    data: {
      id: request.id,
      userId: user.id,
      tokenHash: await hashSessionToken(token),
      createdAt: at,
      expiresAt,
    },
  });
  // The raw token leaves only inside the event.
  const id = randomUUID();
  const payload: UserPasswordResetRequestedPayload = {
    userId: user.id,
    email: user.email,
    link: `/${request.payload.locale}/reset-password?token=${token}`,
  };
  await tx.identityOutboxEvent.create({
    data: {
      id,
      aggregateType: "user",
      aggregateId: user.id,
      eventType: PASSWORD_RESET_REQUESTED,
      payload: {
        id,
        type: PASSWORD_RESET_REQUESTED,
        version: 1,
        occurredAt: at.toISOString(),
        ...causedBy(request),
        payload,
      },
    },
  });
  return { kind: "issued", userId: user.id };
}

/**
 * Whether the account's registration, and its last password write if any, had committed when the
 * request snapshot was taken. A transaction id below the snapshot's `xmin` is visible (the backfill's
 * frozen id 2 included); one in its running list, or at or above its `xmax`, is not.
 */
async function visibleAtRequest(
  tx: TransactionClient,
  userId: string,
  snapshot: string,
): Promise<{ readonly registered: boolean; readonly passwordUnchanged: boolean }> {
  const [row] = await tx.$queryRaw<{ registered: boolean; passwordUnchanged: boolean }[]>`
    SELECT pg_visible_in_snapshot("createdXid", ${snapshot}::pg_snapshot) AS "registered",
           ("passwordChangedXid" IS NULL
             OR pg_visible_in_snapshot("passwordChangedXid", ${snapshot}::pg_snapshot))
             AS "passwordUnchanged"
    FROM "identity"."users" WHERE "id" = ${userId}::uuid`;
  if (row === undefined) {
    throw new Error("reset request: the locked user row was not found");
  }
  return row;
}

/** Records the request's link-less decision; a duplicate fails the transaction (primary key). */
async function decideWithoutLink(
  tx: TransactionClient,
  requestId: string,
  outcome: LinklessResetOutcome,
  at: Date,
): Promise<ResetRequestOutcome> {
  await tx.passwordResetRequestDecision.create({
    data: { requestId, outcome, decidedAt: at },
  });
  return { kind: outcome };
}
