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
   * `requestSeq` orders the request against registrations and password writes; a request recorded
   * before it existed has none and gets no link.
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
 * - `no_account`: no account had the address before the request (none now, or one registered after
 *   it), so registering the address later never earns that request a link;
 * - `password_changed`: the password was reset or changed after the request, which ended every
 *   link of the user then, so the request must not hand out a new one;
 * - `expired`: the request's 30 minutes are over; a link always expires 30 minutes after its
 *   request, never later, however late it is processed. A request recorded before `requestSeq`
 *   existed is decided `expired` too, as nothing orders it against the account's changes;
 * - `issued`: the user's new reset token and the mail's `user.password_reset_requested` event.
 *
 * "Before" and "after" are places in `identity.account_event_seq` (the request's `requestSeq`
 * against `users.createdSeq` and `users.passwordChangedSeq`), which never tie, not times; only the
 * 30 minutes are times, on Postgres's clock (`clock`), so no instance's clock skew moves them.
 *
 * One transaction decides each request, once. It first claims the request with a transaction-scoped
 * advisory lock on its id, so a concurrent delivery (under any message id) waits for this one to
 * commit or roll back, then reads the request's decision and, when there is one, returns it and
 * writes nothing. Otherwise it writes exactly one `password_reset_request_decisions` row (with the
 * token and the outbox row when `issued`) before committing. The row's primary key is the final
 * guarantee: two decisions of one request can never both commit. An issued request's token (whose id
 * is the request's) counts as its `issued` decision too, so a replay after retention pruned the
 * decision row stays issued. Every account change with a smaller place than the request has
 * committed before the request took its place (the address lock, `nextResetRequestSeq`), so a
 * delivery sees every change that counts against it.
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
  if (request.payload.requestSeq === undefined) {
    // Recorded before the deploy that added `requestSeq`: nothing orders it against the account's
    // changes, so it must not issue a link. Deciding it `expired` (the user asks again) instead of
    // dead-lettering it leaves the request with one final decision, like any other (ADR 0033).
    return decideWithoutLink(tx, request.id, "expired", await clock(tx));
  }
  const requestSeq = BigInt(request.payload.requestSeq);
  const user = await tx.user.findUnique({
    where: { email: request.payload.email },
    select: { id: true, email: true },
  });
  // A user deleted since the read has no row to lock and gets no link.
  if (user === null || (await lockUser(tx, user.id)) === undefined) {
    return decideWithoutLink(tx, request.id, "no_account", await clock(tx));
  }
  // Read under the user lock, which every reset and password change takes before stamping
  // `passwordChangedSeq`: one that took its place before this request has committed by now.
  const account = await tx.user.findUniqueOrThrow({
    where: { id: user.id },
    select: { createdSeq: true, passwordChangedSeq: true },
  });
  // Read after the locks, so the wait for them counts against the request's window.
  const at = await clock(tx);
  if (account.createdSeq > requestSeq) {
    return decideWithoutLink(tx, request.id, "no_account", at);
  }
  if (account.passwordChangedSeq !== null && account.passwordChangedSeq > requestSeq) {
    return decideWithoutLink(tx, request.id, "password_changed", at);
  }
  const requestedAt = new Date(request.occurredAt);
  const expiresAt = new Date(requestedAt.getTime() + PASSWORD_RESET_TTL_MS);
  if (at >= expiresAt) {
    return decideWithoutLink(tx, request.id, "expired", at);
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
