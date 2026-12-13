import { z } from "zod";
import { decodeEventCursor } from "./event-cursor";
import { inStorableYears, STORABLE_YEARS } from "./storable-date";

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

/** How many events one `events.list` page holds. */
export const EVENT_PAGE_SIZE = 20;

/**
 * The filters of `events.list`, one schema per field so the events page can keep the valid ones of
 * a URL query string and drop the rest. `from` / `to` are calendar dates in each event's venue's
 * time zone (ADR 0031), inclusive.
 */
export const eventListFilters = {
  q: z.string().trim().max(100),
  category: eventCategory,
  city: z.string().trim().max(100),
  from: z.iso.date().refine(inStorableYears, STORABLE_YEARS),
  to: z.iso.date().refine(inStorableYears, STORABLE_YEARS),
  availableOnly: z.boolean(),
};

/** The cursor is opaque to clients; one this API did not issue is refused naming the field. */
const eventCursor = z.string().transform((value, ctx) => {
  const decoded = decodeEventCursor(value);
  if (decoded === undefined) {
    ctx.addIssue({ code: "custom", message: "cursor is not one events.list returned" });
    return z.NEVER;
  }
  return decoded;
});

export const eventListInput = z
  .object({
    q: eventListFilters.q.optional(),
    category: eventListFilters.category.optional(),
    city: eventListFilters.city.optional(),
    from: eventListFilters.from.optional(),
    to: eventListFilters.to.optional(),
    availableOnly: eventListFilters.availableOnly.optional(),
    cursor: eventCursor.optional(),
  })
  .optional();

export type EventListQuery = NonNullable<z.output<typeof eventListInput>>;

export const eventListOutput = z.object({
  items: z.array(eventSummary),
  /** Pass it as `cursor` for the next page; `null` on the last page. */
  nextCursor: z.string().nullable(),
});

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
