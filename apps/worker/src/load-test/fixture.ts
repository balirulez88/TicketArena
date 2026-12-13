import type { PrismaClient } from "@ticketarena/db";

/** Seats the hot-seat scenario fights over (spec: 500 virtual users on 10 seats). */
export const HOT_SEAT_COUNT = 10;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
// Both events start a day after the run begins, well after any queue window: a run's holds are
// never refused because its event has started.
const STARTS_IN_MS = 24 * HOUR_MS;
// The seeded venue whose first row holds the hot seats; any seeded venue would do.
const VENUE = "Arena Central";

export interface LoadTestEvents {
  readonly stormEventId: string;
  readonly hotSeatEventId: string;
  readonly hotSeatSeatIds: readonly string[];
}

/**
 * Creates the two events one load-test run needs, named after `runId` so a run never inherits
 * another run's queue, holds or orders. Needs the seeded catalog (`seedCatalog`).
 *
 * - Storm: on sale, queue open for six hours, so every join queues and the worker's ticker admits
 *   from it at `admitRate` (ADR 0008); it has no seats, only the waiting room is under test.
 * - Hot seat: on sale with its queue already closed, so a join admits at once and the run
 *   measures seat contention only, on exactly `HOT_SEAT_COUNT` seats.
 *
 * Both start in the future (category `OTHER`), so neither is cut off by its start.
 */
export async function prepareLoadTestEvents(
  prisma: PrismaClient,
  now: Date,
  runId: string,
): Promise<LoadTestEvents> {
  const venue = await prisma.venue.findUniqueOrThrow({ where: { name: VENUE } });
  const row = await prisma.row.findFirstOrThrow({
    where: { section: { venueId: venue.id } },
    orderBy: [{ section: { name: "asc" } }, { label: "asc" }],
  });
  const at = (offsetMs: number) => new Date(now.getTime() + offsetMs);

  const storm = await prisma.event.create({
    data: {
      venueId: venue.id,
      name: `Load test queue storm ${runId}`,
      startsAt: at(STARTS_IN_MS),
      category: "OTHER",
      queueOpensAt: at(-10 * MINUTE_MS),
      onSaleAt: at(-5 * MINUTE_MS),
      queueClosesAt: at(6 * HOUR_MS),
    },
  });
  const hotSeat = await prisma.event.create({
    data: {
      venueId: venue.id,
      name: `Load test hot seat ${runId}`,
      startsAt: at(STARTS_IN_MS),
      category: "OTHER",
      queueOpensAt: at(-2 * HOUR_MS),
      onSaleAt: at(-HOUR_MS),
      queueClosesAt: at(-HOUR_MS),
      seats: {
        create: Array.from({ length: HOT_SEAT_COUNT }, (_, index) => ({
          rowId: row.id,
          number: index + 1,
        })),
      },
    },
    include: { seats: { select: { id: true }, orderBy: { number: "asc" } } },
  });

  return {
    stormEventId: storm.id,
    hotSeatEventId: hotSeat.id,
    hotSeatSeatIds: hotSeat.seats.map((seat) => seat.id),
  };
}
