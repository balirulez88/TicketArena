import { randomUUID } from "node:crypto";
import {
  causedBy,
  type UserPasswordResetRequestedPayload,
  type UserPasswordResetRequestReceivedPayload,
} from "@ticketarena/contracts";
import type { TransactionClient } from "@ticketarena/db";
import { hashSessionToken, lockUser, newSessionToken } from "./tokens";

/** A reset link works this long after it was issued (spec: password reset). */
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
  readonly correlationId: string;
  readonly payload: UserPasswordResetRequestReceivedPayload;
}

/** What one delivery of a request did; never the address, the token or the link. */
export type ResetRequestOutcome =
  | { readonly kind: "issued"; readonly userId: string }
  | { readonly kind: "already_issued"; readonly userId: string }
  | { readonly kind: "no_account" };

/**
 * Issues the link a received reset request asks for, inside the caller's transaction: for an
 * address with an account, the user's new reset token and the mail's `user.password_reset_requested`
 * event in that one transaction (ADR 0003); for any other address nothing. The token's row takes the
 * request's id, so a request delivered again (under any message id) finds its link already issued and
 * writes nothing: at most one token and one mail per request that found an account when it was
 * delivered. A request that found none recorded nothing, so if the address is registered before a
 * redelivery under another message id, that delivery issues the new account a link.
 */
export async function issueRequestedResetLink(
  tx: TransactionClient,
  request: ReceivedResetRequest,
  now: () => Date,
): Promise<ResetRequestOutcome> {
  const user = await tx.user.findUnique({
    where: { email: request.payload.email },
    select: { id: true, email: true },
  });
  // A user deleted since the read has no row to lock and gets no link.
  if (user === null || (await lockUser(tx, user.id)) === undefined) {
    return { kind: "no_account" };
  }
  // Under the user lock: a concurrent delivery of the same request waits for this one's commit
  // and then finds its token.
  const issued = await tx.passwordResetToken.findUnique({
    where: { id: request.id },
    select: { id: true },
  });
  if (issued !== null) {
    return { kind: "already_issued", userId: user.id };
  }
  // Read after the lock: the link is valid for its full lifetime from when it exists.
  const at = now();
  const token = newSessionToken();
  await tx.passwordResetToken.create({
    data: {
      id: request.id,
      userId: user.id,
      tokenHash: await hashSessionToken(token),
      createdAt: at,
      expiresAt: new Date(at.getTime() + PASSWORD_RESET_TTL_MS),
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
