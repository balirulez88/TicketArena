import { z } from "zod";

const eventIdInput = z.object({ eventId: z.uuid() });

export const eventInput = eventIdInput;
export const seatMapInput = eventIdInput;

const sectionPrice = z.object({
  id: z.uuid(),
  name: z.string(),
  priceMinor: z.number().int().nonnegative(),
  currency: z.string().length(3),
});

/** The categories an event can have; the same values as the database's `EventCategory`. */
export const eventCategory = z.enum(["CONCERT", "THEATRE", "SPORT", "OTHER"]);

/** A time zone the runtime can format in (an IANA name such as `Europe/Budapest`). */
const timeZone = z.string().refine(
  (name) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: name });
      return true;
    } catch {
      return false;
    }
  },
  { message: "must be an IANA time zone name" },
);

const eventSummary = z.object({
  id: z.uuid(),
  name: z.string(),
  venueName: z.string(),
  /** An instant (stored in UTC); shown in `timeZone`, the venue's (ADR 0031). */
  startsAt: z.date(),
  category: eventCategory,
  city: z.string(),
  timeZone,
  onSaleAt: z.date(),
  queueOpensAt: z.date(),
  queueClosesAt: z.date(),
  demo: z.boolean(),
});

export const eventListOutput = z.array(eventSummary);

export const eventDetailOutput = eventSummary.extend({ sections: z.array(sectionPrice) });

export const seatMapOutput = z.object({
  eventId: z.uuid(),
  seats: z.array(
    z.object({
      id: z.uuid(),
      section: z.string(),
      row: z.string(),
      number: z.number().int().positive(),
      status: z.enum(["AVAILABLE", "HELD", "IN_CHECKOUT", "SOLD"]),
      priceMinor: z.number().int().nonnegative(),
      currency: z.string().length(3),
    }),
  ),
});
