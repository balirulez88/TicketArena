import { randomUUID } from "node:crypto";
import { envelopeSchema, userVerificationRequestedPayloadSchema } from "@ticketarena/contracts";
import { createPrismaClient, type PrismaClient } from "@ticketarena/db";
import { connectJetStreamMessageBus, type MessageBus } from "@ticketarena/messaging";
import { setupTestDatabase, setupTestNats } from "@ticketarena/test-infra";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServiceConsumers } from "./consumers.js";
import { createMockNotificationProvider } from "./notification/index.js";
import { startWorker } from "./worker.js";

// Seam 3 (spec: accounts, testing decisions): an identity outbox row, as registration or a resend
// commits it, travels through the worker's identity relay and the real broker to the mock
// Notification service, which records exactly one email for it, also when it is delivered twice.
const database = setupTestDatabase();
const nats = setupTestNats();

let prisma: PrismaClient;
let bus: MessageBus;

beforeAll(async () => {
  prisma = createPrismaClient({ connectionString: database.url, driver: "pg" });
  bus = await connectJetStreamMessageBus({
    servers: nats.url,
    streamPrefix: nats.streamPrefix,
    subjectPrefix: nats.subjectPrefix,
  });
});

afterAll(async () => {
  await bus.close();
  await prisma.$disconnect();
});

/** The user and the `user.verification_requested` row the web app writes in one transaction. */
async function verificationRequested(email: string) {
  const userId = randomUUID();
  await prisma.user.create({
    data: { id: userId, email, passwordHash: "h", createdAt: new Date() },
  });
  const envelope = envelopeSchema(userVerificationRequestedPayloadSchema).parse({
    id: randomUUID(),
    type: "user.verification_requested",
    version: 1,
    occurredAt: new Date().toISOString(),
    correlationId: randomUUID(),
    causationId: null,
    payload: { userId, email, link: `/en/confirm-email?token=${"t".repeat(43)}` },
  });
  await prisma.identityOutboxEvent.create({
    data: {
      id: envelope.id,
      aggregateType: "user",
      aggregateId: userId,
      eventType: envelope.type,
      payload: envelope,
    },
  });
  return envelope;
}

function processedCopies(messageIds: readonly string[]) {
  return prisma.notificationProcessedMessage.count({
    where: { consumer: "notification-verification", messageId: { in: [...messageIds] } },
  });
}

describe("user.verification_requested -> identity relay -> Notification", () => {
  it("records exactly one confirmation email for the address, also when the message is delivered twice", async () => {
    const provider = createMockNotificationProvider();
    const worker = await startWorker({
      bus,
      prisma,
      port: 0,
      relay: { intervalMs: 20 },
      consumers: createServiceConsumers({
        prisma,
        clock: { now: () => new Date(), sleep: async () => undefined },
        random: { next: () => 0 },
        newId: randomUUID,
        notificationProvider: provider,
      }),
    });
    try {
      const email = `user-${randomUUID()}@example.com`;
      const envelope = await verificationRequested(email);

      await expect.poll(() => processedCopies([envelope.id]), { timeout: 15_000 }).toBe(1);
      expect(
        await prisma.identityOutboxEvent.findUniqueOrThrow({ where: { id: envelope.id } }),
      ).toMatchObject({ status: "PUBLISHED" });

      // The same event again under another message id, as after a relay crash past the broker's
      // duplicate window: the consumer's checkpoint does not know it, the Notification record does.
      const again = `${envelope.id}:again`;
      await bus.publish({
        subject: "ta.user.verification_requested",
        data: JSON.stringify(envelope),
        msgId: again,
      });
      await expect.poll(() => processedCopies([envelope.id, again]), { timeout: 15_000 }).toBe(2);

      const records = await prisma.notification.findMany({ where: { recipient: email } });
      expect(records).toMatchObject([
        {
          sourceEventId: envelope.id,
          channel: "EMAIL",
          template: "email-verification",
          status: "SENT",
        },
      ]);
      expect(provider.deliveries()).toEqual([
        {
          idempotencyKey: records[0]?.id,
          channel: "EMAIL",
          recipient: email,
          template: "email-verification",
        },
      ]);
    } finally {
      await worker.stop();
    }
  });
});
