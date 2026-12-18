import {
  envelopeSchema,
  type Logger,
  silentLogger,
  userPasswordResetRequestReceivedPayloadSchema,
} from "@ticketarena/contracts";
import type { TransactionClient } from "@ticketarena/db";
import { type DatabaseClock, issueRequestedResetLink, postgresClock } from "@ticketarena/identity";

export interface PasswordResetRequestHandlerDeps {
  /** Postgres's clock unless a test pins it: the request is decided on it (ADR 0033). */
  readonly databaseClock?: DatabaseClock;
  readonly logger?: Logger;
}

const requestReceivedEnvelope = envelopeSchema(userPasswordResetRequestReceivedPayloadSchema);

/**
 * The Identity service's background step for a recorded reset request
 * (`user.password_reset_request_received`): issues the link when the address had an account at the
 * time of the request, its password has not changed since, and the request's 30 minutes are not
 * over; otherwise it records why not (`issueRequestedResetLink`). Bind it to a consumer runner with
 * `service: "identity"`, so the decision, the mail's `user.password_reset_requested` event and the
 * dedupe row share one transaction (ADR 0003, ADR 0007). `processed_messages` absorbs a redelivery;
 * a request delivered under another message id finds its decision, link or no link, and writes
 * nothing, so a request issues at most one link and one mail. A failure rolls everything back and
 * the runner retries it; the request's answer was given long before, the same as for any other
 * address. Log lines carry the user id or the link-less outcome, never the address, the token or
 * the link.
 */
export function createPasswordResetRequestHandler(deps: PasswordResetRequestHandlerDeps) {
  const logger = deps.logger ?? silentLogger;
  const databaseClock = deps.databaseClock ?? postgresClock;

  return async function handlePasswordResetRequest(
    tx: TransactionClient,
    message: { readonly data: string },
  ): Promise<undefined> {
    const request = requestReceivedEnvelope.parse(JSON.parse(message.data));
    const outcome = await issueRequestedResetLink(tx, request, databaseClock);
    if (outcome.kind === "issued") {
      logger.info({ userId: outcome.userId }, "password reset link issued");
    } else if (outcome.kind === "already_issued") {
      logger.info(
        { userId: outcome.userId },
        "password reset link already issued for this request",
      );
    } else if (outcome.kind === "already_decided") {
      logger.info({ outcome: outcome.outcome }, "password reset request already decided");
    } else {
      logger.info({ outcome: outcome.kind }, "password reset request issued no link");
    }
    return undefined;
  };
}
