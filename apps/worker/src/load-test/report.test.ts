import { randomUUID } from "node:crypto";
import { createPrismaClient, type PrismaClient } from "@ticketarena/db";
import { seedCatalog } from "@ticketarena/db/seed";
import { setupTestDatabase, setupTestRedis } from "@ticketarena/test-infra";
import { createRedisQueueStore } from "@ticketarena/waiting-room";
import { createClient } from "redis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prepareLoadTestEvents } from "./fixture.js";
import {
  admissionReport,
  oversellReport,
  readAdmissions,
  readRelayRows,
  relayReport,
  summarize,
} from "./report.js";

// The load-test report (ticket 39): what the k6 runs are judged by after the fact, read from the
// real stores the system wrote, never from what the load generator believed happened.
const database = setupTestDatabase();
const redis = setupTestRedis();
const redisClient = createClient({ url: redis.url });
let prisma: PrismaClient;

const NOW = new Date("2027-05-01T12:00:00.000Z");

beforeAll(async () => {
  prisma = createPrismaClient({ connectionString: database.url, driver: "pg" });
  await redisClient.connect();
  await seedCatalog(prisma, NOW);
});

afterAll(async () => {
  redisClient.destroy();
  await prisma.$disconnect();
});

describe("summarize", () => {
  it("reports nearest-rank p50, p95, p99 and the max", () => {
    const values = Array.from({ length: 100 }, (_, index) => 100 - index);
    expect(summarize(values)).toEqual({ count: 100, p50: 50, p95: 95, p99: 99, max: 100 });
  });

  it("reports nulls for no values rather than inventing a latency", () => {
    expect(summarize([])).toEqual({ count: 0, p50: null, p95: null, p99: null, max: null });
  });
});

describe("admissionReport", () => {
  it("counts admissions per tick and in any one-second window, and passes within admitRate", () => {
    const ticks = [0, 1_005, 2_011, 3_020].map((offset) => NOW.getTime() + offset);
    const admittedAt = ticks.flatMap((tick, index) =>
      Array.from({ length: index === 3 ? 4 : 10 }, () => tick),
    );
    expect(admissionReport(admittedAt, 10)).toEqual({
      admitRate: 10,
      admissions: 34,
      ticks: 4,
      maxPerTick: 10,
      maxInAnySecond: 10,
      // Each tick stands for one second of refill: four ticks over 3.02 s span 4.02 s.
      meanPerSecond: 34 / 4.02,
      withinAdmitRate: true,
      minTickGapMs: 1_005,
      maxBucketExcess: 0,
      withinTokenBucket: true,
    });
  });

  it("fails when two ticks inside one second together admit more than admitRate", () => {
    const admittedAt = [
      ...Array.from({ length: 10 }, () => NOW.getTime()),
      ...Array.from({ length: 3 }, () => NOW.getTime() + 400),
    ];
    const report = admissionReport(admittedAt, 10);
    expect(report.maxPerTick).toBe(10);
    expect(report.maxInAnySecond).toBe(13);
    expect(report.withinAdmitRate).toBe(false);
    // Yet within the bucket (burst 10 + 10/s x 0.4 s = 14): the two readings must be told apart.
    expect(report.minTickGapMs).toBe(400);
    expect(report.maxBucketExcess).toBe(0);
    expect(report.withinTokenBucket).toBe(true);
  });

  it("fails the token bucket when admissions outrun burst plus refill", () => {
    const admittedAt = [
      ...Array.from({ length: 10 }, () => NOW.getTime()),
      ...Array.from({ length: 8 }, () => NOW.getTime() + 500),
    ];
    const report = admissionReport(admittedAt, 10);
    expect(report.maxBucketExcess).toBe(3);
    expect(report.withinTokenBucket).toBe(false);
  });

  it("reports an empty run as zero admissions, within the rate", () => {
    expect(admissionReport([], 10)).toEqual({
      admitRate: 10,
      admissions: 0,
      ticks: 0,
      maxPerTick: 0,
      maxInAnySecond: 0,
      meanPerSecond: 0,
      withinAdmitRate: true,
      minTickGapMs: null,
      maxBucketExcess: 0,
      withinTokenBucket: true,
    });
  });
});

describe("readAdmissions", () => {
  it("returns when every admission of the event was granted, from the real queue store", async () => {
    const prefix = `${redis.prefix}${randomUUID()}:`;
    // Stands in for Redis TIME, which stamps the log (ADR 0026), so the stamps are known.
    const redisTime = { now: NOW };
    const store = createRedisQueueStore(redisClient, {
      prefix,
      executionClock: { now: () => redisTime.now },
    });
    const eventId = randomUUID();
    for (const member of ["a", "b", "c"]) {
      await store.join(eventId, member, { kind: "SEQUENCE" }, NOW);
    }
    const request = { admitRate: 2, maxActive: 100, admissionTtlMs: 30 * 60_000 };
    await store.admit(eventId, { ...request, now: NOW, jtis: ["j1", "j2"] });
    const later = new Date(NOW.getTime() + 1_000);
    redisTime.now = later;
    await store.admit(eventId, { ...request, now: later, jtis: ["j3", "j4"] });

    expect(await readAdmissions(redisClient, prefix, eventId)).toEqual({
      admittedAtMs: [NOW.getTime(), NOW.getTime(), later.getTime()],
      live: 3,
    });
  });

  it("still counts admissions whose slots were freed (left, released, reaped) before the report", async () => {
    const prefix = `${redis.prefix}${randomUUID()}:`;
    const store = createRedisQueueStore(redisClient, {
      prefix,
      executionClock: { now: () => NOW },
    });
    const eventId = randomUUID();
    for (const member of ["a", "b", "c", "d"]) {
      await store.join(eventId, member, { kind: "SEQUENCE" }, NOW);
    }
    const ttl = 30 * 60_000;
    await store.admit(eventId, {
      now: NOW,
      admitRate: 4,
      maxActive: 100,
      admissionTtlMs: ttl,
      jtis: ["j1", "j2", "j3", "j4"],
    });
    await store.leave(eventId, "a");
    await store.releaseSlot(eventId, "b");
    const idle = new Date(NOW.getTime() + 91_000);
    await store.heartbeat(eventId, "d", idle);
    await store.reap(eventId, {
      now: idle,
      idleBefore: new Date(NOW.getTime() + 1),
      batchSize: 10,
    });

    const admissions = await readAdmissions(redisClient, prefix, eventId);
    expect(admissions.live).toBe(1);
    expect(admissions.admittedAtMs).toEqual(Array.from({ length: 4 }, () => NOW.getTime()));
    expect(admissionReport(admissions.admittedAtMs, 4)).toMatchObject({
      admissions: 4,
      maxInAnySecond: 4,
      withinAdmitRate: true,
    });
  });
});

describe("oversellReport", () => {
  async function soldTo(eventId: string, seatIds: readonly string[], status: string) {
    const holdId = randomUUID();
    await prisma.hold.create({
      data: {
        id: holdId,
        eventId,
        sessionId: randomUUID(),
        buyerKey: randomUUID(),
        status: "ORDERED",
        holdExpiresAt: NOW,
        correlationId: randomUUID(),
      },
    });
    await prisma.order.create({
      data: {
        holdId,
        sessionId: randomUUID(),
        buyerKey: randomUUID(),
        contactEmail: "buyer@example.com",
        totalMinor: 100,
        currency: "EUR",
        status: status as "CONFIRMED" | "PENDING_PAYMENT" | "CANCELLED" | "EXPIRED",
        paymentDeadline: NOW,
        idempotencyKey: randomUUID(),
        requestHash: "hash",
        correlationId: randomUUID(),
        createdAt: NOW,
        lines: { create: seatIds.map((seatId) => ({ seatId, priceMinor: 100, currency: "EUR" })) },
      },
    });
  }

  it("finds no oversell when every sold seat has exactly one confirmed order", async () => {
    const events = await prepareLoadTestEvents(prisma, NOW, randomUUID());
    const [first, second] = events.hotSeatSeatIds;
    if (first === undefined || second === undefined) {
      throw new Error("the fixture must create hot seats");
    }
    await prisma.seat.updateMany({
      where: { id: { in: [first, second] } },
      data: { status: "SOLD" },
    });
    await soldTo(events.hotSeatEventId, [first], "CONFIRMED");
    await soldTo(events.hotSeatEventId, [second], "CONFIRMED");
    // A cancelled order of a seat later sold again is history, not an oversell.
    await soldTo(events.hotSeatEventId, [first], "CANCELLED");

    expect(await oversellReport(prisma, events.hotSeatEventId)).toEqual({
      seats: 10,
      soldSeats: 2,
      confirmedOrders: 2,
      seatsInSeveralLiveOrders: [],
      soldSeatsWithoutOneConfirmedOrder: [],
      oversold: false,
    });
  });

  it("reports a seat in two live orders and a sold seat without its confirmed order", async () => {
    const events = await prepareLoadTestEvents(prisma, NOW, randomUUID());
    const [twice, orphan] = events.hotSeatSeatIds;
    if (twice === undefined || orphan === undefined) {
      throw new Error("the fixture must create hot seats");
    }
    await prisma.seat.updateMany({
      where: { id: { in: [twice, orphan] } },
      data: { status: "SOLD" },
    });
    await soldTo(events.hotSeatEventId, [twice], "CONFIRMED");
    await soldTo(events.hotSeatEventId, [twice], "PENDING_PAYMENT");

    const report = await oversellReport(prisma, events.hotSeatEventId);
    expect(report.seatsInSeveralLiveOrders).toEqual([twice]);
    expect(report.soldSeatsWithoutOneConfirmedOrder).toEqual([orphan]);
    expect(report.oversold).toBe(true);
  });
});

describe("relayReport", () => {
  const at = (offsetMs: number) => NOW.getTime() + offsetMs;

  it("separates relay ticks by the poll gap and reports the per-row publish step within a tick", () => {
    // Tick 1 publishes three rows 2 ms and 4 ms apart; tick 2 starts 300 ms later (>= 250 ms).
    const rows = [
      { createdAtMs: at(0), publishedAtMs: at(100) },
      { createdAtMs: at(0), publishedAtMs: at(102) },
      { createdAtMs: at(10), publishedAtMs: at(106) },
      { createdAtMs: at(300), publishedAtMs: at(406) },
      { createdAtMs: at(400), publishedAtMs: null },
    ];
    expect(relayReport(rows, 250)).toEqual({
      rows: 5,
      published: 4,
      pending: 1,
      commitToPublishMs: { count: 4, p50: 100, p95: 106, p99: 106, max: 106 },
      publishStepMs: { count: 2, p50: 2, p95: 4, p99: 4, max: 4 },
      ticks: 2,
      throughputPerSecond: 4 / 0.306,
      peakPerSecond: 4,
    });
  });

  it("reports no throughput when nothing was published", () => {
    const report = relayReport([{ createdAtMs: at(0), publishedAtMs: null }], 250);
    expect(report.published).toBe(0);
    expect(report.throughputPerSecond).toBe(0);
    expect(report.publishStepMs.count).toBe(0);
  });

  it("reads every service's outbox rows created since the run started", async () => {
    // A second of slack: the row's createdAt comes from the database clock.
    const since = new Date(Date.now() - 1_000);
    const published = new Date(since.getTime() + 50);
    await prisma.outboxEvent.create({
      data: {
        aggregateType: "hold",
        aggregateId: randomUUID(),
        eventType: "seat.held",
        payload: {},
        status: "PUBLISHED",
        publishedAt: published,
      },
    });
    await prisma.paymentOutboxEvent.create({
      data: {
        aggregateType: "payment",
        aggregateId: randomUUID(),
        eventType: "payment.captured",
        payload: {},
      },
    });

    const rows = await readRelayRows(prisma, since);
    expect(rows.booking).toHaveLength(1);
    expect(rows.booking[0]?.publishedAtMs).toBe(published.getTime());
    expect(rows.payment).toEqual([expect.objectContaining({ publishedAtMs: null })]);
    expect(rows.notification).toEqual([]);
  });
});
