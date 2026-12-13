import { randomUUID } from "node:crypto";
import { createPrismaClient, type PrismaClient } from "@ticketarena/db";
import { seedCatalog } from "@ticketarena/db/seed";
import { setupTestDatabase } from "@ticketarena/test-infra";
import { createScheduleAdmissionPolicy } from "@ticketarena/waiting-room";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HOT_SEAT_COUNT, prepareLoadTestEvents } from "./fixture.js";

// The events the k6 scenarios run against (ticket 39), created through the real schema.
const database = setupTestDatabase();
let prisma: PrismaClient;
const NOW = new Date("2027-05-01T12:00:00.000Z");
const policy = createScheduleAdmissionPolicy();

beforeAll(async () => {
  prisma = createPrismaClient({ connectionString: database.url, driver: "pg" });
  await seedCatalog(prisma, NOW);
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("prepareLoadTestEvents", () => {
  it("opens the storm event's queue after its on-sale, so the ticker admits from it", async () => {
    const { stormEventId } = await prepareLoadTestEvents(prisma, NOW, randomUUID());
    const event = await prisma.event.findUniqueOrThrow({ where: { id: stormEventId } });

    expect(policy.phase(event, NOW)).toBe("ACTIVE");
    expect(event.onSaleAt.getTime()).toBeLessThan(NOW.getTime());
    // Still open hours later: a run never outlives its queue window.
    expect(policy.phase(event, new Date(NOW.getTime() + 2 * 3_600_000))).toBe("ACTIVE");
  });

  it("puts the hot-seat event on sale with its queue closed and exactly ten available seats", async () => {
    const { hotSeatEventId, hotSeatSeatIds } = await prepareLoadTestEvents(
      prisma,
      NOW,
      randomUUID(),
    );
    const event = await prisma.event.findUniqueOrThrow({ where: { id: hotSeatEventId } });
    const seats = await prisma.seat.findMany({ where: { eventId: hotSeatEventId } });

    expect(HOT_SEAT_COUNT).toBe(10);
    expect(policy.phase(event, NOW)).toBe("CLOSED");
    expect(event.onSaleAt.getTime()).toBeLessThan(NOW.getTime());
    expect(event.demo).toBe(false);
    expect(seats).toHaveLength(HOT_SEAT_COUNT);
    expect(seats.every((seat) => seat.status === "AVAILABLE")).toBe(true);
    expect([...hotSeatSeatIds].sort()).toEqual(seats.map((seat) => seat.id).sort());
  });

  it("starts both events in the future, after their queues close, so a run's holds are never refused for a started event", async () => {
    const { stormEventId, hotSeatEventId } = await prepareLoadTestEvents(prisma, NOW, randomUUID());
    const events = await prisma.event.findMany({
      where: { id: { in: [stormEventId, hotSeatEventId] } },
    });

    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.startsAt.getTime()).toBeGreaterThan(NOW.getTime());
      expect(event.startsAt.getTime()).toBeGreaterThan(event.queueClosesAt.getTime());
      expect(event.category).toBe("OTHER");
    }
  });

  it("creates new events for every run, so runs never share state", async () => {
    const first = await prepareLoadTestEvents(prisma, NOW, randomUUID());
    const second = await prepareLoadTestEvents(prisma, NOW, randomUUID());

    expect(second.stormEventId).not.toBe(first.stormEventId);
    expect(second.hotSeatEventId).not.toBe(first.hotSeatEventId);
  });
});
