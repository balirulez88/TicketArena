import type { PrismaClient } from "@ticketarena/db";
import type { z } from "zod";
import type { seatMapOutput } from "./routers/catalog-schemas";

export type SeatMap = z.infer<typeof seatMapOutput>;

/**
 * The event's full seat map, or `undefined` for an unknown event. Seats come in a fixed order, so
 * two reads without a seat change in between are equal.
 */
export async function readSeatMap(db: PrismaClient, eventId: string): Promise<SeatMap | undefined> {
  const event = await db.event.findUnique({ where: { id: eventId }, select: { id: true } });
  if (event === null) {
    return undefined;
  }
  const seats = await db.seat.findMany({
    where: { eventId: event.id },
    include: { row: { include: { section: true } } },
    orderBy: [{ row: { section: { name: "asc" } } }, { row: { label: "asc" } }, { number: "asc" }],
  });
  return {
    eventId: event.id,
    seats: seats.map((seat) => ({
      id: seat.id,
      section: seat.row.section.name,
      row: seat.row.label,
      number: seat.number,
      status: seat.status,
      priceMinor: seat.row.section.priceMinor,
      currency: seat.row.section.currency,
    })),
  };
}
