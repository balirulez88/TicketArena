import {
  envelopeSchema,
  userPasswordResetRequestReceivedPayloadSchema,
} from "@ticketarena/contracts";
import type { PrismaClient } from "@ticketarena/db";
import {
  type DatabaseClock,
  issueRequestedResetLink,
  normalizeEmail,
  PASSWORD_RESET_REQUEST_RECEIVED,
  postgresClock,
} from "@ticketarena/identity";

const receivedEnvelope = envelopeSchema(userPasswordResetRequestReceivedPayloadSchema);

/** The `user.password_reset_request_received` rows recorded for an address, oldest first. */
export function resetRequestsFor(db: () => PrismaClient, email: string) {
  return db().identityOutboxEvent.findMany({
    where: {
      eventType: PASSWORD_RESET_REQUEST_RECEIVED,
      payload: { path: ["payload", "email"], equals: normalizeEmail(email) },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
}

/**
 * Test-only: the Identity service's background step for every reset request recorded for an
 * address, as the worker's consumer runs it once the relay delivered them (the worker's own tests
 * cover that delivery). Running it again is harmless: a request issues at most one link.
 */
export async function deliverResetRequests(
  db: () => PrismaClient,
  email: string,
  clock: DatabaseClock = postgresClock,
): Promise<void> {
  for (const row of await resetRequestsFor(db, email)) {
    const request = receivedEnvelope.parse(row.payload);
    await db().$transaction((tx) => issueRequestedResetLink(tx, request, clock));
  }
}
