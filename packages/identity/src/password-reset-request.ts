import { randomUUID } from "node:crypto";
import {
  causedBy,
  type UserPasswordResetRequestedPayload,
  type UserPasswordResetRequestReceivedPayload,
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
   * When the web app recorded the request, read from Postgres's clock (`DatabaseClock`): the time
   * the request is decided as of.
   */
  readonly occurredAt: string;
  readonly correlationId: string;
  readonly payload: UserPasswordResetRequestReceivedPayload;
}

/** Why a request issued no link; recorded once per request as its final outcome. */
export const linklessResetOutcomeSchema = z.enum(["no_account", "password_changed", "expired"]);

export type LinklessResetOutcome = z.infer<typeof linklessResetOutcomeSchema>;

/** What one delivery of a request did; never the address, the token or the link. */
export type ResetRequestOutcome =
  | { readonly kind: "issued"; readonly userId: string }
  | { readonly kind: "already_issued"; readonly userId: string }
  | { readonly kind: "already_decided"; readonly outcome: LinklessResetOutcome }
  | { readonly kind: LinklessResetOutcome };

/**
 * Issues the link a received reset request asks for, inside the caller's transaction, deciding the
 * request as of the time it was made (its `occurredAt`), not of when it is processed:
 *
 * - `no_account`: no account had the address when the request was made (none now, or one created
 *   after it), so registering the address later never earns that request a link;
 * - `password_changed`: the password was reset or changed after the request, which ended every
 *   link of the user then, so the request must not hand out a new one;
 * - `expired`: the request's 30 minutes are over; a link always expires 30 minutes after its
 *   request, never later, however late it is processed;
 * - otherwise the user's new reset token and the mail's `user.password_reset_requested` event, in
 *   this one transaction (ADR 0003).
 *
 * Every time compared here is Postgres's (`clock`): the request's `occurredAt`, `createdAt`,
 * `passwordChangedAt` and the time the request is processed, so no instance's clock skew reorders
 * them.
 *
 * The outcome is final per request: an issued token's row takes the request's id, and a link-less
 * outcome is recorded in `password_reset_request_outcomes` under it, so a request delivered again
 * (under any message id) finds its decision and writes nothing. At most one token and one mail per
 * request, and none for a request once decided against.
 */
export async function issueRequestedResetLink(
  tx: TransactionClient,
  request: ReceivedResetRequest,
  clock: DatabaseClock,
): Promise<ResetRequestOutcome> {
  const requestedAt = new Date(request.occurredAt);
  const decided = await decisionOf(tx, request.id);
  if (decided !== undefined) {
    return decided;
  }
  const user = await tx.user.findUnique({
    where: { email: request.payload.email },
    select: { id: true, email: true },
  });
  // A user deleted since the read has no row to lock and gets no link.
  if (user === null || (await lockUser(tx, user.id)) === undefined) {
    return decideWithoutLink(tx, request.id, "no_account", await clock(tx));
  }
  // Under the user lock: a concurrent delivery of the same request waits for this one's commit
  // and then finds its decision. So does a reset or a password change, which takes the same lock,
  // so the account read below is the one the link would be issued against.
  const again = await decisionOf(tx, request.id);
  if (again !== undefined) {
    return again;
  }
  const account = await tx.user.findUniqueOrThrow({
    where: { id: user.id },
    select: { createdAt: true, passwordChangedAt: true },
  });
  // Read after the lock, so the wait for it counts against the request's window.
  const at = await clock(tx);
  if (account.createdAt > requestedAt) {
    return decideWithoutLink(tx, request.id, "no_account", at);
  }
  if (account.passwordChangedAt !== null && account.passwordChangedAt > requestedAt) {
    return decideWithoutLink(tx, request.id, "password_changed", at);
  }
  const expiresAt = new Date(requestedAt.getTime() + PASSWORD_RESET_TTL_MS);
  if (at >= expiresAt) {
    return decideWithoutLink(tx, request.id, "expired", at);
  }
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

/** The request's earlier final outcome, when a delivery already decided it. */
async function decisionOf(
  tx: TransactionClient,
  requestId: string,
): Promise<ResetRequestOutcome | undefined> {
  const issued = await tx.passwordResetToken.findUnique({
    where: { id: requestId },
    select: { userId: true },
  });
  if (issued !== null) {
    return { kind: "already_issued", userId: issued.userId };
  }
  const outcome = await tx.passwordResetRequestOutcome.findUnique({
    where: { requestId },
    select: { outcome: true },
  });
  return outcome === null
    ? undefined
    : { kind: "already_decided", outcome: linklessResetOutcomeSchema.parse(outcome.outcome) };
}

/**
 * Records the request's link-less outcome. Duplicates skipped (`ON CONFLICT DO NOTHING`): a concurrent delivery of a
 * request without an account (no user lock to queue on) waits for the first one's row and then
 * leaves it; both reached the same outcome, since an account created after the request never
 * counts for it.
 */
async function decideWithoutLink(
  tx: TransactionClient,
  requestId: string,
  outcome: LinklessResetOutcome,
  at: Date,
): Promise<ResetRequestOutcome> {
  await tx.passwordResetRequestOutcome.createMany({
    data: [{ requestId, outcome, decidedAt: at }],
    skipDuplicates: true,
  });
  return { kind: outcome };
}
