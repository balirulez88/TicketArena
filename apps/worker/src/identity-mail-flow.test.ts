import { randomUUID } from "node:crypto";
import {
  envelopeSchema,
  userPasswordResetRequestedPayloadSchema,
  userVerificationRequestedPayloadSchema,
} from "@ticketarena/contracts";
import { createPrismaClient, type PrismaClient } from "@ticketarena/db";
import { nextAccountChangeSeq, nextResetRequestSeq } from "@ticketarena/identity";
import { connectJetStreamMessageBus, type MessageBus } from "@ticketarena/messaging";
import { setupTestDatabase, setupTestNats } from "@ticketarena/test-infra";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServiceConsumers } from "./consumers.js";
import { createMockNotificationProvider } from "./notification/index.js";
import { startWorker } from "./worker.js";

// Seam 3 (spec: accounts, testing decisions): an identity outbox row, as registration, a resend or
// the reset request's background step commits it, travels through the worker's identity relay and
// the real broker to the mock Notification service, which records exactly one email for it, also
// when it is delivered twice. A reset request itself takes one more hop first: the web app records
// it, and the worker's identity consumer issues the link that the mail then carries.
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

/** The identity mails: each event's subject, payload schema, link page, consumer and template. */
const MAILS = {
  "user.verification_requested": {
    schema: userVerificationRequestedPayloadSchema,
    page: "confirm-email",
    consumer: "notification-verification",
    template: "email-verification",
  },
  "user.password_reset_requested": {
    schema: userPasswordResetRequestedPayloadSchema,
    page: "reset-password",
    consumer: "notification-password-reset",
    template: "password-reset",
  },
} as const;

type MailEvent = keyof typeof MAILS;

/** The user and the identity outbox row the web app writes for it in one transaction. */
async function mailRequested(type: MailEvent, email: string) {
  const userId = randomUUID();
  await prisma.user.create({
    data: { id: userId, email, passwordHash: "h", createdAt: new Date() },
  });
  const envelope = envelopeSchema(MAILS[type].schema).parse({
    id: randomUUID(),
    type,
    version: 1,
    occurredAt: new Date().toISOString(),
    correlationId: randomUUID(),
    causationId: null,
    payload: { userId, email, link: `/en/${MAILS[type].page}?token=${"t".repeat(43)}` },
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

function processedCopies(type: MailEvent, messageIds: readonly string[]) {
  return prisma.notificationProcessedMessage.count({
    where: { consumer: MAILS[type].consumer, messageId: { in: [...messageIds] } },
  });
}

describe.each(Object.keys(MAILS) as MailEvent[])("%s -> identity relay -> Notification", (type) => {
  it("records exactly one email for the address, also when the message is delivered twice", async () => {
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
      const envelope = await mailRequested(type, email);

      await expect.poll(() => processedCopies(type, [envelope.id]), { timeout: 15_000 }).toBe(1);
      expect(
        await prisma.identityOutboxEvent.findUniqueOrThrow({ where: { id: envelope.id } }),
      ).toMatchObject({ status: "PUBLISHED" });

      // The same event again under another message id, as after a relay crash past the broker's
      // duplicate window: the consumer's checkpoint does not know it, the Notification record does.
      const again = `${envelope.id}:again`;
      await bus.publish({
        subject: `ta.${type}`,
        data: JSON.stringify(envelope),
        msgId: again,
      });
      await expect
        .poll(() => processedCopies(type, [envelope.id, again]), { timeout: 15_000 })
        .toBe(2);

      const records = await prisma.notification.findMany({ where: { recipient: email } });
      expect(records).toMatchObject([
        {
          sourceEventId: envelope.id,
          channel: "EMAIL",
          template: MAILS[type].template,
          status: "SENT",
        },
      ]);
      expect(provider.deliveries()).toEqual([
        {
          idempotencyKey: records[0]?.id,
          channel: "EMAIL",
          recipient: email,
          template: MAILS[type].template,
        },
      ]);
    } finally {
      await worker.stop();
    }
  });
});

describe("user.password_reset_request_received -> identity consumer -> identity relay -> Notification", () => {
  it("records exactly one reset email for an address with an account, also when the request is delivered twice", async () => {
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
      const userId = randomUUID();
      const email = `user-${userId}@example.com`;
      await prisma.user.create({
        data: { id: userId, email, passwordHash: "h", createdAt: new Date() },
      });
      // The row the web app's `account.requestPasswordReset` writes, and nothing else.
      const request = {
        id: randomUUID(),
        type: "user.password_reset_request_received",
        version: 1,
        occurredAt: new Date().toISOString(),
        correlationId: randomUUID(),
        causationId: null,
        payload: {
          email,
          locale: "en",
          requestSeq: Number(await prisma.$transaction((tx) => nextResetRequestSeq(tx, email))),
        },
      };
      await prisma.identityOutboxEvent.create({
        data: {
          id: request.id,
          aggregateType: "password_reset_request",
          aggregateId: request.id,
          eventType: request.type,
          payload: request,
        },
      });
      const requestCopies = (messageIds: readonly string[]) =>
        prisma.identityProcessedMessage.count({
          where: {
            consumer: "identity-password-reset-request",
            messageId: { in: [...messageIds] },
          },
        });
      const mails = () => prisma.notification.findMany({ where: { recipient: email } });

      await expect.poll(async () => (await mails()).length, { timeout: 15_000 }).toBe(1);
      expect(await requestCopies([request.id])).toBe(1);

      // The request again under another message id, as after a relay crash past the broker's
      // duplicate window: the consumer's checkpoint does not know it, the issued token does.
      const again = `${request.id}:again`;
      await bus.publish({
        subject: `ta.${request.type}`,
        data: JSON.stringify(request),
        msgId: again,
      });
      await expect.poll(() => requestCopies([request.id, again]), { timeout: 15_000 }).toBe(2);

      expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(1);
      const records = await mails();
      expect(records).toMatchObject([
        { channel: "EMAIL", template: "password-reset", status: "SENT" },
      ]);
      expect(provider.deliveries()).toEqual([
        {
          idempotencyKey: records[0]?.id,
          channel: "EMAIL",
          recipient: email,
          template: "password-reset",
        },
      ]);
    } finally {
      await worker.stop();
    }
  });

  it("sends no reset email for a request made before the password was changed", async () => {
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
      const userId = randomUUID();
      const email = `user-${userId}@example.com`;
      const requestedAt = new Date();
      await prisma.user.create({
        data: { id: userId, email, passwordHash: "h", createdAt: requestedAt },
      });
      const request = {
        id: randomUUID(),
        type: "user.password_reset_request_received",
        version: 1,
        occurredAt: requestedAt.toISOString(),
        correlationId: randomUUID(),
        causationId: null,
        payload: {
          email,
          locale: "en",
          requestSeq: Number(await prisma.$transaction((tx) => nextResetRequestSeq(tx, email))),
        },
      };
      // The password was reset or changed after the request, before the worker saw it.
      await prisma.user.update({
        where: { id: userId },
        data: {
          passwordChangedSeq: await prisma.$transaction((tx) => nextAccountChangeSeq(tx, email)),
        },
      });
      await prisma.identityOutboxEvent.create({
        data: {
          id: request.id,
          aggregateType: "password_reset_request",
          aggregateId: request.id,
          eventType: request.type,
          payload: request,
        },
      });

      await expect
        .poll(
          () =>
            prisma.identityProcessedMessage.count({
              where: { consumer: "identity-password-reset-request", messageId: request.id },
            }),
          { timeout: 15_000 },
        )
        .toBe(1);

      expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(0);
      expect(
        await prisma.passwordResetRequestDecision.findUnique({ where: { requestId: request.id } }),
      ).toMatchObject({ outcome: "password_changed" });
      expect(
        await prisma.identityOutboxEvent.count({
          where: { eventType: "user.password_reset_requested", aggregateId: userId },
        }),
      ).toBe(0);
      expect(provider.deliveries()).toEqual([]);
    } finally {
      await worker.stop();
    }
  });

  it("decides a request recorded before requestSeq existed expired, with no link, instead of dead-lettering it", async () => {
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
      const userId = randomUUID();
      const email = `user-${userId}@example.com`;
      await prisma.user.create({
        data: { id: userId, email, passwordHash: "h", createdAt: new Date() },
      });
      // A row the web app wrote before the deploy that added `requestSeq` (ADR 0033).
      const request = {
        id: randomUUID(),
        type: "user.password_reset_request_received",
        version: 1,
        occurredAt: new Date().toISOString(),
        correlationId: randomUUID(),
        causationId: null,
        payload: { email, locale: "en" },
      };
      await prisma.identityOutboxEvent.create({
        data: {
          id: request.id,
          aggregateType: "password_reset_request",
          aggregateId: request.id,
          eventType: request.type,
          payload: request,
        },
      });

      // A dead-lettered message writes no processed_messages row: this one was handled.
      await expect
        .poll(
          () =>
            prisma.identityProcessedMessage.count({
              where: { consumer: "identity-password-reset-request", messageId: request.id },
            }),
          { timeout: 15_000 },
        )
        .toBe(1);

      expect(
        await prisma.passwordResetRequestDecision.findUnique({ where: { requestId: request.id } }),
      ).toMatchObject({ outcome: "expired" });
      expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(0);
      expect(
        await prisma.identityOutboxEvent.count({
          where: { eventType: "user.password_reset_requested", aggregateId: userId },
        }),
      ).toBe(0);
      expect(provider.deliveries()).toEqual([]);
    } finally {
      await worker.stop();
    }
  });
});
