import {
  envelopeSchema,
  type Logger,
  silentLogger,
  userPasswordResetRequestReceivedPayloadSchema,
} from "@ticketarena/contracts";
import type { TransactionClient } from "@ticketarena/db";
import { issueRequestedResetLink } from "@ticketarena/identity";

export interface PasswordResetRequestHandlerDeps {
  readonly clock: { now(): Date };
  readonly logger?: Logger;
}

const requestReceivedEnvelope = envelopeSchema(userPasswordResetRequestReceivedPayloadSchema);

/**
 * The Identity service's background step for a recorded reset request
 * (`user.password_reset_request_received`): issues the link when the address has an account, and
 * does nothing otherwise. Bind it to a consumer runner with `service: "identity"`, so the token, the
 * mail's `user.password_reset_requested` event and the dedupe row share one transaction (ADR 0003,
 * ADR 0007). `processed_messages` absorbs a redelivery; a request delivered under another message id
 * finds its token already issued (`issueRequestedResetLink`), so a request that found an account
 * issues at most one link and one mail. A failure rolls everything back and the runner retries it; the request's answer was given
 * long before, the same as for any other address. Log lines carry the user id only, never the
 * address, the token or the link.
 */
export function createPasswordResetRequestHandler(deps: PasswordResetRequestHandlerDeps) {
  const logger = deps.logger ?? silentLogger;

  return async function handlePasswordResetRequest(
    tx: TransactionClient,
    message: { readonly data: string },
  ): Promise<undefined> {
    const request = requestReceivedEnvelope.parse(JSON.parse(message.data));
    const outcome = await issueRequestedResetLink(tx, request, () => deps.clock.now());
    if (outcome.kind === "issued") {
      logger.info({ userId: outcome.userId }, "password reset link issued");
    } else if (outcome.kind === "already_issued") {
      logger.info(
        { userId: outcome.userId },
        "password reset link already issued for this request",
      );
    } else {
      logger.info({}, "password reset request matches no account");
    }
    return undefined;
  };
}
