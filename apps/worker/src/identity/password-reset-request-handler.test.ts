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
// injected: the Postgres clock the request is decided on (ADR 0033), pinned so a test can move it.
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
const MINUTE_MS = 60_000;
const RESET_TTL_MS = 30 * MINUTE_MS;
const at = (minutes: number) => new Date(ISSUED_AT.getTime() + minutes * MINUTE_MS);

let logLines: string[] = [];
const logger: Logger = {
  info: (fields, message) => logLines.push(JSON.stringify({ fields, message })),
  warn: (fields, message) => logLines.push(JSON.stringify({ fields, message })),
  error: (fields, message) => logLines.push(JSON.stringify({ fields, message })),
  child: () => logger,
};

/**
 * A request as the web app records it: the normalized address and the page's language, made at
 * `occurredAt`.
 */
function requestReceived(email: string, locale = "en", occurredAt = ISSUED_AT) {
  const id = randomUUID();
  return {
    id,
    type: "user.password_reset_request_received",
    version: 1,
    occurredAt: occurredAt.toISOString(),
    correlationId: randomUUID(),
    causationId: null,
    payload: { email, locale },
  };
}

async function knownUser(createdAt = ISSUED_AT) {
  const userId = randomUUID();
  const email = `user-${userId}@example.com`;
  await prisma.user.create({
    data: { id: userId, email, passwordHash: "h", createdAt },
  });
  return { userId, email };
}

/**
 * An identity consumer for reset requests on a fresh durable name and subject, whose Postgres clock
 * reads `now`.
 */
async function requestRunner(now = ISSUED_AT) {
  sequence += 1;
  const subject = `ta.user.password_reset_request_case${sequence}`;
  const consumer = `identity-password-reset-request-case${sequence}`;
  const runner = await createConsumerRunner({
    bus,
    prisma,
    service: "identity",
    consumer,
    filterSubject: subject,
    handler: createPasswordResetRequestHandler({ databaseClock: async () => now, logger }),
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

  it("issues one link for a request processed within its window, expiring 30 minutes after the request", async () => {
    const { userId, email } = await knownUser();
    const consumer = await requestRunner(at(29));
    const request = requestReceived(email);
    try {
      await deliver(consumer, request);
    } finally {
      await consumer.runner.stop();
    }

    expect(await prisma.passwordResetToken.findMany({ where: { userId } })).toMatchObject([
      { id: request.id, createdAt: at(29), expiresAt: at(30), usedAt: null, invalidatedAt: null },
    ]);
    expect(await resetMails(userId)).toHaveLength(1);
  });

  it("issues no link for a request processed 30 minutes or more after it was made, and a redelivery on a lagging clock issues none either", async () => {
    const { userId, email } = await knownUser();
    const late = await requestRunner(at(30));
    const request = requestReceived(email);
    try {
      await deliver(late, request);
    } finally {
      await late.runner.stop();
    }
    // Another worker whose clock still lies inside the window gets the request again under another
    // message id: the request's outcome was final.
    const lagging = await requestRunner(at(1));
    try {
      await deliver(lagging, request, `${request.id}:again`);
    } finally {
      await lagging.runner.stop();
    }

    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(0);
    expect(await resetMails(userId)).toHaveLength(0);
    expect(await outcomeOf(request.id)).toMatchObject({ outcome: "expired", decidedAt: at(30) });
  });

  it("issues no link for a request made before a password reset or change and processed after it, nor on its redelivery", async () => {
    const { userId, email } = await knownUser();
    const request = requestReceived(email, "en", at(1));
    // The web's reset or change committed after the request was made.
    await prisma.user.update({ where: { id: userId }, data: { passwordChangedAt: at(2) } });
    const consumer = await requestRunner(at(3));
    try {
      await deliver(consumer, request);
      await deliver(consumer, request, `${request.id}:again`);
    } finally {
      await consumer.runner.stop();
    }

    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(0);
    expect(await resetMails(userId)).toHaveLength(0);
    expect(await outcomeOf(request.id)).toMatchObject({ outcome: "password_changed" });
    expect(
      await prisma.identityProcessedMessage.count({ where: { consumer: consumer.consumer } }),
    ).toBe(2);
  });

  it("issues a link for a request made after the latest password change", async () => {
    const { userId, email } = await knownUser();
    await prisma.user.update({ where: { id: userId }, data: { passwordChangedAt: at(1) } });
    const consumer = await requestRunner(at(3));
    try {
      await deliver(consumer, requestReceived(email, "en", at(1)));
    } finally {
      await consumer.runner.stop();
    }

    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(1);
    expect(await resetMails(userId)).toHaveLength(1);
  });

  it("issues no link for an address registered after the request and before it was processed, nor on its redelivery", async () => {
    const email = `late-${randomUUID()}@example.com`;
    const request = requestReceived(email, "en", at(1));
    const consumer = await requestRunner(at(3));
    let userId = "";
    try {
      ({ userId } = await knownUserWith(email, at(2)));
      await deliver(consumer, request);
      await deliver(consumer, request, `${request.id}:again`);
    } finally {
      await consumer.runner.stop();
    }

    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(0);
    expect(await resetMails(userId)).toHaveLength(0);
    expect(await outcomeOf(request.id)).toMatchObject({ outcome: "no_account" });
  });

  it("an unknown address's outcome is final: an account registered with it before a redelivery gets no link", async () => {
    const email = `later-${randomUUID()}@example.com`;
    const request = requestReceived(email);
    const consumer = await requestRunner(at(1));
    let userId = "";
    try {
      await deliver(consumer, request);
      ({ userId } = await knownUserWith(email, ISSUED_AT));
      await deliver(consumer, request, `${request.id}:again`);
    } finally {
      await consumer.runner.stop();
    }

    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(0);
    expect(await resetMails(userId)).toHaveLength(0);
    expect(await outcomeOf(request.id)).toMatchObject({ outcome: "no_account", decidedAt: at(1) });
  });
});

const outcomeOf = (requestId: string) =>
  prisma.passwordResetRequestOutcome.findUnique({ where: { requestId } });

async function knownUserWith(email: string, createdAt: Date) {
  const userId = randomUUID();
  await prisma.user.create({ data: { id: userId, email, passwordHash: "h", createdAt } });
  return { userId };
}
