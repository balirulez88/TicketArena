import { randomUUID } from "node:crypto";
import {
  envelopeSchema,
  type Logger,
  userPasswordResetRequestedPayloadSchema,
} from "@ticketarena/contracts";
import { createPrismaClient, type PrismaClient } from "@ticketarena/db";
import {
  connectJetStreamMessageBus,
  createConsumerRunner,
  type MessageBus,
} from "@ticketarena/messaging";
import { setupTestDatabase, setupTestNats } from "@ticketarena/test-infra";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPasswordResetRequestHandler } from "./password-reset-request-handler.js";

// The Identity service's background step for a recorded reset request, run by a real consumer
// runner on its identity `processed_messages`, over the real broker and Postgres. Only the clock is
// injected.
const database = setupTestDatabase();
const nats = setupTestNats();

let prisma: PrismaClient;
let bus: MessageBus;
let sequence = 0;

beforeAll(async () => {
  prisma = createPrismaClient({ connectionString: database.url, driver: "pg" });
  bus = await connectJetStreamMessageBus({
    servers: nats.url,
    streamPrefix: nats.streamPrefix,
    subjectPrefix: nats.subjectPrefix,
  });
  await bus.ensureTopology();
});

afterAll(async () => {
  await bus.close();
  await prisma.$disconnect();
});

const ISSUED_AT = new Date("2027-04-02T09:00:00.000Z");
const RESET_TTL_MS = 30 * 60 * 1000;

let logLines: string[] = [];
const logger: Logger = {
  info: (fields, message) => logLines.push(JSON.stringify({ fields, message })),
  warn: (fields, message) => logLines.push(JSON.stringify({ fields, message })),
  error: (fields, message) => logLines.push(JSON.stringify({ fields, message })),
  child: () => logger,
};

/** A request as the web app records it: the normalized address and the page's language. */
function requestReceived(email: string, locale = "en") {
  const id = randomUUID();
  return {
    id,
    type: "user.password_reset_request_received",
    version: 1,
    occurredAt: ISSUED_AT.toISOString(),
    correlationId: randomUUID(),
    causationId: null,
    payload: { email, locale },
  };
}

async function knownUser() {
  const userId = randomUUID();
  const email = `user-${userId}@example.com`;
  await prisma.user.create({
    data: { id: userId, email, passwordHash: "h", createdAt: ISSUED_AT },
  });
  return { userId, email };
}

/** An identity consumer for reset requests on a fresh durable name and subject. */
async function requestRunner() {
  sequence += 1;
  const subject = `ta.user.password_reset_request_case${sequence}`;
  const consumer = `identity-password-reset-request-case${sequence}`;
  const runner = await createConsumerRunner({
    bus,
    prisma,
    service: "identity",
    consumer,
    filterSubject: subject,
    handler: createPasswordResetRequestHandler({ clock: { now: () => ISSUED_AT }, logger }),
  });
  return { runner, subject, consumer };
}

/** Delivers the request under `msgId` and waits until the runner has handled it. */
async function deliver(
  { runner, subject }: Awaited<ReturnType<typeof requestRunner>>,
  envelope: ReturnType<typeof requestReceived>,
  msgId = envelope.id,
) {
  await bus.publish({ subject, data: JSON.stringify(envelope), msgId });
  await expect.poll(() => runner.pollOnce(), { timeout: 10_000 }).toBeGreaterThan(0);
}

const resetMails = (userId: string) =>
  prisma.identityOutboxEvent.findMany({
    where: { eventType: "user.password_reset_requested", aggregateId: userId },
  });

const mailEnvelope = envelopeSchema(userPasswordResetRequestedPayloadSchema);

describe("identity password reset request consumer", () => {
  it("issues one reset token and one user.password_reset_requested for an address with an account, caused by the request", async () => {
    const { userId, email } = await knownUser();
    const consumer = await requestRunner();
    const request = requestReceived(email, "hu");
    try {
      await deliver(consumer, request);
    } finally {
      await consumer.runner.stop();
    }

    const tokens = await prisma.passwordResetToken.findMany({ where: { userId } });
    expect(tokens).toMatchObject([
      {
        createdAt: ISSUED_AT,
        expiresAt: new Date(ISSUED_AT.getTime() + RESET_TTL_MS),
        usedAt: null,
        invalidatedAt: null,
      },
    ]);
    const mails = await resetMails(userId);
    expect(mails).toHaveLength(1);
    const mail = mailEnvelope.parse(mails[0]?.payload);
    expect(mail).toMatchObject({
      type: "user.password_reset_requested",
      correlationId: request.correlationId,
      causationId: request.id,
      payload: { userId, email },
    });
    const token = new URL(mail.payload.link, "http://x").searchParams.get("token") ?? "";
    expect(mail.payload.link).toMatch(/^\/hu\/reset-password\?token=[A-Za-z0-9_-]{43}$/);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    expect(tokens[0]?.tokenHash).toBe(Buffer.from(digest).toString("hex"));
    expect(
      await prisma.identityProcessedMessage.count({
        where: { consumer: consumer.consumer, messageId: request.id },
      }),
    ).toBe(1);
  });

  it("issues nothing more when the same request is delivered again, under its own or another message id", async () => {
    const { userId, email } = await knownUser();
    const consumer = await requestRunner();
    const request = requestReceived(email);
    try {
      await deliver(consumer, request);
      // The same request under another message id, as after a relay crash past the broker's
      // duplicate window: the checkpoint does not know it, the issued token does.
      await deliver(consumer, request, `${request.id}:again`);
    } finally {
      await consumer.runner.stop();
    }

    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(1);
    expect(await resetMails(userId)).toHaveLength(1);
    expect(
      await prisma.identityProcessedMessage.count({ where: { consumer: consumer.consumer } }),
    ).toBe(2);
  });

  it("issues no token and no mail for an address without an account, nor for a malformed one", async () => {
    const consumer = await requestRunner();
    const tokensBefore = await prisma.passwordResetToken.count();
    const mailsBefore = await prisma.identityOutboxEvent.count({
      where: { eventType: "user.password_reset_requested" },
    });
    const requests = [
      requestReceived(`nobody-${randomUUID()}@example.com`),
      requestReceived(`not an address ${randomUUID()}`),
    ];
    try {
      for (const request of requests) {
        await deliver(consumer, request);
      }
    } finally {
      await consumer.runner.stop();
    }

    expect(await prisma.passwordResetToken.count()).toBe(tokensBefore);
    expect(
      await prisma.identityOutboxEvent.count({
        where: { eventType: "user.password_reset_requested" },
      }),
    ).toBe(mailsBefore);
    expect(
      await prisma.identityProcessedMessage.count({ where: { consumer: consumer.consumer } }),
    ).toBe(2);
  });

  it("logs no address, token or link", async () => {
    const { email } = await knownUser();
    const unknown = `nobody-${randomUUID()}@example.com`;
    const consumer = await requestRunner();
    logLines = [];
    try {
      await deliver(consumer, requestReceived(email));
      await deliver(consumer, requestReceived(unknown));
    } finally {
      await consumer.runner.stop();
    }

    const log = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    for (const secret of [email, unknown, "reset-password", "token="]) {
      expect(log).not.toContain(secret);
    }
  });
});
