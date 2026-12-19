import { randomUUID } from "node:crypto";
import {
  envelopeSchema,
  type Logger,
  userPasswordResetRequestedPayloadSchema,
} from "@ticketarena/contracts";
import { createPrismaClient, type PrismaClient, type TransactionClient } from "@ticketarena/db";
import { currentRequestSnapshot, writePassword } from "@ticketarena/identity";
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
// injected: the Postgres clock the request's 30 minutes run on (ADR 0033), pinned so a test can move
// it, and so a request and an account change can share one millisecond. Their order is Postgres's
// real transaction visibility: the request snapshot against the account write xids.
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
 * `occurredAt`, with the request snapshot taken now, in the transaction that writes the request's
 * intake outbox row.
 */
async function requestReceived(email: string, locale = "en", occurredAt = ISSUED_AT) {
  const id = randomUUID();
  return prisma.$transaction(async (tx) => {
    const envelope = {
      id,
      type: "user.password_reset_request_received",
      version: 1,
      occurredAt: occurredAt.toISOString(),
      correlationId: randomUUID(),
      causationId: null,
      payload: {
        email,
        locale,
        snapshot: await currentRequestSnapshot(tx),
      },
    };
    await tx.identityOutboxEvent.create({
      data: {
        id,
        aggregateType: "password_reset_request",
        aggregateId: id,
        eventType: envelope.type,
        payload: envelope,
      },
    });
    return envelope;
  });
}

/**
 * The request's intake outbox row is gone, as after a point-in-time restore to before the intake
 * committed: the event, still in the stream, comes from a history this database no longer has.
 */
async function intakeDiscarded(request: { readonly id: string }) {
  await prisma.identityOutboxEvent.delete({ where: { id: request.id } });
}

/** A password reset or change of the user, as the web app writes it, committed now. */
async function passwordChanged(userId: string) {
  await prisma.$transaction((tx) => writePassword(tx, userId, "changed"));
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
async function requestRunner(
  now = ISSUED_AT,
  afterHandling: () => Promise<void> = async () => undefined,
) {
  sequence += 1;
  const subject = `ta.user.password_reset_request_case${sequence}`;
  const consumer = `identity-password-reset-request-case${sequence}`;
  // This runner's own log lines (its handler's and the runner's), also kept in `logLines`.
  const messages: string[] = [];
  const runnerLogger: Logger = {
    info: (fields, message) => {
      messages.push(message ?? "");
      logger.info(fields, message);
    },
    warn: (fields, message) => {
      messages.push(message ?? "");
      logger.warn(fields, message);
    },
    error: (fields, message) => {
      messages.push(message ?? "");
      logger.error(fields, message);
    },
    child: () => runnerLogger,
  };
  const handle = createPasswordResetRequestHandler({
    databaseClock: async () => now,
    logger: runnerLogger,
  });
  const runner = await createConsumerRunner({
    bus,
    prisma,
    service: "identity",
    consumer,
    filterSubject: subject,
    logger: runnerLogger,
    handler: async (tx: TransactionClient, message: { readonly data: string }) => {
      const result = await handle(tx, message);
      await afterHandling();
      return result;
    },
  });
  return { runner, subject, consumer, messages };
}

/**
 * A runner whose delivery, once the handler decided, keeps its transaction open until `commit`:
 * `decided` settles then, so a test can act while that decision is not yet committed.
 */
async function pausedRunner() {
  let decided = (): void => undefined;
  const decision = new Promise<void>((resolve) => {
    decided = resolve;
  });
  let commit = (): void => undefined;
  const committed = new Promise<void>((resolve) => {
    commit = resolve;
  });
  const consumer = await requestRunner(ISSUED_AT, async () => {
    decided();
    await committed;
  });
  return { consumer, decided: decision, commit };
}

/**
 * Waits until this many sessions of the test database wait on an advisory lock (a request's claim),
 * not on a row, a transaction id or anything else another test might hold. The paused delivery's
 * transaction is open meanwhile under the runner's 5 s default timeout, so the budget stays well
 * below it: a slow host fails here, with this message, not with that transaction timing out.
 */
async function claimWaiters(count: number): Promise<void> {
  await expect
    .poll(
      async () => {
        const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
          SELECT count(DISTINCT l.pid)::int AS waiting
          FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE l.locktype = 'advisory' AND NOT l.granted AND a.datname = current_database()`;
        return row?.waiting ?? 0;
      },
      { timeout: 2_000 },
    )
    .toBeGreaterThanOrEqual(count);
}

type Request = Awaited<ReturnType<typeof requestReceived>>;

/** Delivers the request under `msgId` and waits until the runner has handled it. */
async function deliver(
  { runner, subject }: Awaited<ReturnType<typeof requestRunner>>,
  envelope: Request,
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
    const request = await requestReceived(email, "hu");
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
    const request = await requestReceived(email);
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
    expect(await decisionOf(request.id)).toMatchObject({ outcome: "issued", decidedAt: ISSUED_AT });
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
      await requestReceived(`nobody-${randomUUID()}@example.com`),
      await requestReceived(`not an address ${randomUUID()}`),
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
      await deliver(consumer, await requestReceived(email));
      await deliver(consumer, await requestReceived(unknown));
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
    const request = await requestReceived(email);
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
    const request = await requestReceived(email);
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
    expect(await decisionOf(request.id)).toMatchObject({ outcome: "expired", decidedAt: at(30) });
  });

  // The request and the account change share one millisecond on the pinned clock: only whether the
  // change had committed when the request snapshot was taken orders them.
  it("(a) issues no link for a request followed by a password reset or change in the same millisecond, nor on its redelivery", async () => {
    const { userId, email } = await knownUser();
    const request = await requestReceived(email);
    await passwordChanged(userId);
    const consumer = await requestRunner();
    try {
      await deliver(consumer, request);
      await deliver(consumer, request, `${request.id}:again`);
    } finally {
      await consumer.runner.stop();
    }

    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(0);
    expect(await resetMails(userId)).toHaveLength(0);
    expect(await decisionOf(request.id)).toMatchObject({ outcome: "password_changed" });
    expect(
      await prisma.identityProcessedMessage.count({ where: { consumer: consumer.consumer } }),
    ).toBe(2);
  });

  it("(b) issues a link for a request made after a password reset or change in the same millisecond", async () => {
    const { userId, email } = await knownUser();
    await passwordChanged(userId);
    const request = await requestReceived(email);
    const consumer = await requestRunner();
    try {
      await deliver(consumer, request);
    } finally {
      await consumer.runner.stop();
    }

    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(1);
    expect(await resetMails(userId)).toHaveLength(1);
    expect(await decisionOf(request.id)).toMatchObject({ outcome: "issued" });
  });

  it("(c) issues no link for an address registered after the request in the same millisecond, nor on its redelivery", async () => {
    const email = `late-${randomUUID()}@example.com`;
    const request = await requestReceived(email);
    const { userId } = await knownUserWith(email, ISSUED_AT);
    const consumer = await requestRunner();
    try {
      await deliver(consumer, request);
      await deliver(consumer, request, `${request.id}:again`);
    } finally {
      await consumer.runner.stop();
    }

    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(0);
    expect(await resetMails(userId)).toHaveLength(0);
    expect(await decisionOf(request.id)).toMatchObject({ outcome: "no_account" });
  });

  it("(d) issues a link for an address registered before the request in the same millisecond", async () => {
    const { userId, email } = await knownUser(ISSUED_AT);
    const request = await requestReceived(email);
    const consumer = await requestRunner();
    try {
      await deliver(consumer, request);
    } finally {
      await consumer.runner.stop();
    }

    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(1);
    expect(await resetMails(userId)).toHaveLength(1);
  });

  it("an issued request replayed after retention pruned its decision and receipt stays issued: no other decision, no second link", async () => {
    const { userId, email } = await knownUser();
    const consumer = await requestRunner();
    const request = await requestReceived(email);
    try {
      await deliver(consumer, request);
    } finally {
      await consumer.runner.stop();
    }
    // The retention job prunes both 14 days on; `outbox:republish` can still send the request again
    // under its original id. The broker's duplicate window is long over by then, so the handler gets
    // it as a first delivery, run here directly in a consumer's transaction, 14 days on.
    await prisma.passwordResetRequestDecision.delete({ where: { requestId: request.id } });
    await prisma.identityProcessedMessage.deleteMany({ where: { messageId: request.id } });
    const replay = createPasswordResetRequestHandler({
      databaseClock: async () => at(14 * 24 * 60),
      logger,
    });
    await prisma.$transaction((tx) => replay(tx, { data: JSON.stringify(request) }));

    expect(await decisionOf(request.id)).toBeNull();
    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(1);
    expect(await resetMails(userId)).toHaveLength(1);
    expect(logLines.at(-1)).toContain("password reset request already decided");
    expect(logLines.at(-1)).toContain('"decision":"issued"');
  });

  // A replay (`outbox:republish`) 14 days on, after retention pruned the decision and the receipt,
  // of a request that issued no link: no token carries its id, so it is decided again. The expiry
  // comes first, so it is `expired`, as documented, whatever the account has become since.
  it.each([
    [
      "its account's password was changed after it",
      async () => {
        const { userId, email } = await knownUser();
        const request = await requestReceived(email);
        await passwordChanged(userId);
        return request;
      },
    ],
    [
      "its address was registered only after it",
      async () => {
        const email = `replayed-${randomUUID()}@example.com`;
        const request = await requestReceived(email);
        await knownUserWith(email, ISSUED_AT);
        return request;
      },
    ],
  ])(
    "a link-less request replayed after retention, where %s, is decided expired",
    async (_, made) => {
      const request = await made();
      const replay = createPasswordResetRequestHandler({
        databaseClock: async () => at(14 * 24 * 60),
        logger,
      });

      await prisma.$transaction((tx) => replay(tx, { data: JSON.stringify(request) }));

      expect(await decisionOf(request.id)).toMatchObject({
        outcome: "expired",
        decidedAt: at(14 * 24 * 60),
      });
      expect(await prisma.passwordResetToken.count({ where: { id: request.id } })).toBe(0);
    },
  );

  it("an unknown address's outcome is final: an account registered with it before a redelivery gets no link", async () => {
    const email = `later-${randomUUID()}@example.com`;
    const request = await requestReceived(email);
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
    expect(await decisionOf(request.id)).toMatchObject({ outcome: "no_account", decidedAt: at(1) });
  });
});

// A point-in-time restore starts a new history of the database while the stream, stored apart,
// still holds requests recorded after the restore point. Their snapshots name transaction ids this
// history may have given to other writes, so only a request whose intake outbox row (written in the
// snapshot's transaction) is in this database is compared with its account (ADR 0033).
describe("a request from a database history this database does not have", () => {
  it("is decided expired, recorded, with no token and no mail, even though its snapshot sees the account", async () => {
    // Registered long before the request: its snapshot sees the registration, so only the missing
    // intake row keeps it from issuing a link.
    const { userId, email } = await knownUser(at(-60 * 24));
    const request = await requestReceived(email);
    await intakeDiscarded(request);
    const consumer = await requestRunner(at(1));
    try {
      await deliver(consumer, request);
    } finally {
      await consumer.runner.stop();
    }

    expect(await decisionOf(request.id)).toMatchObject({ outcome: "expired", decidedAt: at(1) });
    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(0);
    expect(await resetMails(userId)).toHaveLength(0);
  });

  it("an outbox row with the request's id but another event type is not its intake row", async () => {
    const { userId, email } = await knownUser(at(-60 * 24));
    const request = await requestReceived(email);
    await prisma.identityOutboxEvent.update({
      where: { id: request.id },
      data: { eventType: "user.verification_requested" },
    });
    const consumer = await requestRunner(at(1));
    try {
      await deliver(consumer, request);
    } finally {
      await consumer.runner.stop();
    }

    expect(await decisionOf(request.id)).toMatchObject({ outcome: "expired", decidedAt: at(1) });
    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(0);
  });

  it("a request whose intake row is in this database issues its link as before", async () => {
    const { userId, email } = await knownUser(at(-60 * 24));
    const request = await requestReceived(email);
    const consumer = await requestRunner(at(1));
    try {
      await deliver(consumer, request);
    } finally {
      await consumer.runner.stop();
    }

    expect(await decisionOf(request.id)).toMatchObject({ outcome: "issued", decidedAt: at(1) });
    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(1);
    expect(await resetMails(userId)).toHaveLength(1);
  });

  it("an existing decision keeps precedence when the intake row is missing", async () => {
    const email = `decided-${randomUUID()}@example.com`;
    const request = await requestReceived(email);
    const consumer = await requestRunner(at(1));
    try {
      await deliver(consumer, request);
      await intakeDiscarded(request);
      await deliver(consumer, request, `${request.id}:again`);
    } finally {
      await consumer.runner.stop();
    }

    expect(await decisionOf(request.id)).toMatchObject({ outcome: "no_account", decidedAt: at(1) });
    expect(consumer.messages).toContain("password reset request already decided");
  });

  it("an issued token keeps precedence when the intake row and the decision are gone", async () => {
    const { userId, email } = await knownUser(at(-60 * 24));
    const request = await requestReceived(email);
    const consumer = await requestRunner(at(1));
    try {
      await deliver(consumer, request);
    } finally {
      await consumer.runner.stop();
    }
    await intakeDiscarded(request);
    await prisma.passwordResetRequestDecision.delete({ where: { requestId: request.id } });
    const replay = createPasswordResetRequestHandler({ databaseClock: async () => at(2), logger });
    await prisma.$transaction((tx) => replay(tx, { data: JSON.stringify(request) }));

    expect(await decisionOf(request.id)).toBeNull();
    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(1);
    expect(await resetMails(userId)).toHaveLength(1);
    expect(logLines.at(-1)).toContain('"decision":"issued"');
  });

  // A point-in-time restore to after the intake but before the decision: the intake row is back,
  // and the decision, the token, the mail and the receipt, all written by the decision's
  // transaction, are gone, while the broker had acked the request. The documented recovery replays
  // the consumer from the stream (consumer:recover --ignore-ack-floor); the replay decides the
  // request again, once, as a first delivery, expiry first.
  it.each([
    ["inside its 30 minutes issues one link again", at(5), "issued", 1],
    ["30 minutes or more after it is decided expired", at(40), "expired", 0],
  ] as const)(
    "a request replayed after a restore lost its decision and receipt %s, decided once",
    async (_, replayedAt, outcome, links) => {
      const { userId, email } = await knownUser(at(-60 * 24));
      const request = await requestReceived(email);
      const consumer = await requestRunner(at(1));
      try {
        await deliver(consumer, request);
      } finally {
        await consumer.runner.stop();
      }
      await prisma.passwordResetRequestDecision.delete({ where: { requestId: request.id } });
      await prisma.passwordResetToken.deleteMany({ where: { userId } });
      await prisma.identityOutboxEvent.deleteMany({
        where: { eventType: "user.password_reset_requested", aggregateId: userId },
      });
      await prisma.identityProcessedMessage.deleteMany({ where: { messageId: request.id } });

      const replay = createPasswordResetRequestHandler({
        databaseClock: async () => replayedAt,
        logger,
      });
      await prisma.$transaction((tx) => replay(tx, { data: JSON.stringify(request) }));
      await prisma.$transaction((tx) => replay(tx, { data: JSON.stringify(request) }));

      expect(await decisionOf(request.id)).toMatchObject({ outcome, decidedAt: replayedAt });
      expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(links);
      expect(await resetMails(userId)).toHaveLength(links);
    },
  );
});

describe("concurrent deliveries of one request", () => {
  // Two workers deliver one request under different message ids (two consumers, each with its own
  // processed_messages), and the first one's transaction is held open after it decided: the second
  // runs while that decision is not yet committed, exactly where the two could disagree.
  it("a registration committing between them cannot make one decide no_account and the other issue a link", async () => {
    const email = `in-flight-${randomUUID()}@example.com`;
    // The registration is in flight when the request snapshot is taken and commits only after the
    // first delivery decided: the first finds no account, the second would find one. Its xid is not
    // visible in the snapshot, so it never earns the request a link anyway; the request's claim is
    // what leaves exactly one decision, with no unique violation and no retry.
    let commitRegistration = (): void => undefined;
    const registrationCommits = new Promise<void>((resolve) => {
      commitRegistration = resolve;
    });
    let inserted = (): void => undefined;
    const insertDone = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    const userId = randomUUID();
    const registration = prisma.$transaction(
      async (tx) => {
        await tx.user.create({
          data: { id: userId, email, passwordHash: "h", createdAt: ISSUED_AT },
        });
        inserted();
        await registrationCommits;
      },
      { timeout: 30_000 },
    );
    await insertDone;
    const request = await requestReceived(email);
    const first = await pausedRunner();
    const second = await requestRunner();
    try {
      const firstDelivery = deliver(first.consumer, request);
      await first.decided;
      commitRegistration();
      await registration;
      // The second waits on the request's claim (an advisory lock) until the first commits.
      const secondDelivery = deliver(second, request, `${request.id}:other-worker`);
      await claimWaiters(1);
      first.commit();
      await Promise.all([firstDelivery, secondDelivery]);
    } finally {
      first.commit();
      commitRegistration();
      await Promise.allSettled([registration]);
      await first.consumer.runner.stop();
      await second.runner.stop();
    }

    // Its first and only attempt found the first's decision: no error, no unique violation, no retry.
    expect(second.messages).toEqual(["password reset request already decided", "message handled"]);
    expect(
      await prisma.passwordResetRequestDecision.findMany({ where: { requestId: request.id } }),
    ).toMatchObject([{ outcome: "no_account" }]);
    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(0);
    expect(await resetMails(userId)).toHaveLength(0);
  });

  it("of two concurrent deliveries of a known account's request, one token and one mail are written", async () => {
    const { userId, email } = await knownUser();
    const request = await requestReceived(email);
    const first = await pausedRunner();
    const second = await requestRunner();
    try {
      const firstDelivery = deliver(first.consumer, request);
      await first.decided;
      // The second waits on the request's claim (an advisory lock) until the first commits.
      const secondDelivery = deliver(second, request, `${request.id}:other-worker`);
      await claimWaiters(1);
      first.commit();
      await Promise.all([firstDelivery, secondDelivery]);
    } finally {
      first.commit();
      await first.consumer.runner.stop();
      await second.runner.stop();
    }

    expect(second.messages).toEqual(["password reset request already decided", "message handled"]);
    expect(
      await prisma.passwordResetRequestDecision.findMany({ where: { requestId: request.id } }),
    ).toMatchObject([{ outcome: "issued" }]);
    expect(await prisma.passwordResetToken.count({ where: { userId } })).toBe(1);
    expect(await resetMails(userId)).toHaveLength(1);
    expect(
      await prisma.identityProcessedMessage.count({
        where: { consumer: { in: [first.consumer.consumer, second.consumer] } },
      }),
    ).toBe(2);
  });
});

const decisionOf = (requestId: string) =>
  prisma.passwordResetRequestDecision.findUnique({ where: { requestId } });

async function knownUserWith(email: string, createdAt: Date) {
  const userId = randomUUID();
  await prisma.user.create({ data: { id: userId, email, passwordHash: "h", createdAt } });
  return { userId };
}
