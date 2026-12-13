import type { PrismaClient } from "@ticketarena/db";
import type { z } from "zod";
import type { EventListQuery, eventListOutput } from "./catalog-schemas";
import { EVENT_PAGE_SIZE } from "./catalog-schemas";
import { encodeEventCursor } from "./event-cursor";

type EventListPage = z.output<typeof eventListOutput>;
type ListedEvent = EventListPage["items"][number];

/** True when `query` asks for anything but the first page of every future event. */
export function isFiltered(query: EventListQuery): boolean {
  return (
    (query.q ?? "") !== "" ||
    query.category !== undefined ||
    (query.city ?? "") !== "" ||
    query.from !== undefined ||
    query.to !== undefined ||
    query.availableOnly === true ||
    query.cursor !== undefined
  );
}

/**
 * One page of the future events matching `query`, in `(startsAt, id)` order. Every value from the
 * query travels as a bound parameter; only this module's own fragments are SQL text.
 *
 * - `q` and `city` compare `lower(unaccent(...))` on both sides, so case and accents never matter.
 * - `from` / `to` compare the start's calendar date in the venue's time zone (ADR 0031): an event
 *   at 00:30 local time belongs to that local day even when its UTC date is the day before. A
 *   venue's `timeZone` Postgres does not know fails the query; the seed and fixtures only write
 *   IANA names.
 * - `availableOnly` is a snapshot with booking's lazy-expiry rule: a seat is free when it is
 *   `AVAILABLE`, or `HELD` by a hold whose `holdExpiresAt` has passed. It is advice only; Postgres
 *   decides at hold time (ADR 0005).
 */
export async function searchEvents(
  db: PrismaClient,
  now: Date,
  query: EventListQuery,
): Promise<EventListPage> {
  const params: unknown[] = [now.toISOString()];
  const conditions = [`e."startsAt" > $1::timestamptz`];
  const bind = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };

  if (query.q !== undefined && query.q !== "") {
    const q = `lower(unaccent(${bind(query.q)}::text))`;
    conditions.push(
      `(strpos(lower(unaccent(e."name")), ${q}) > 0 OR strpos(lower(unaccent(v."name")), ${q}) > 0)`,
    );
  }
  if (query.category !== undefined) {
    conditions.push(`e."category"::text = ${bind(query.category)}`);
  }
  if (query.city !== undefined && query.city !== "") {
    conditions.push(`lower(unaccent(v."city")) = lower(unaccent(${bind(query.city)}::text))`);
  }
  const localDate = `(e."startsAt" AT TIME ZONE v."timeZone")::date`;
  if (query.from !== undefined) {
    conditions.push(`${localDate} >= ${bind(query.from)}::date`);
  }
  if (query.to !== undefined) {
    conditions.push(`${localDate} <= ${bind(query.to)}::date`);
  }
  if (query.availableOnly === true) {
    conditions.push(`EXISTS (
      SELECT 1 FROM "seats" s LEFT JOIN "holds" h ON h."id" = s."holdId"
      WHERE s."eventId" = e."id"
        AND (s."status" = 'AVAILABLE' OR (s."status" = 'HELD' AND h."holdExpiresAt" <= $1::timestamptz)))`);
  }
  if (query.cursor !== undefined) {
    conditions.push(
      `(e."startsAt", e."id") > (${bind(query.cursor.startsAt.toISOString())}::timestamptz, ${bind(query.cursor.id)}::uuid)`,
    );
  }
  // One row more than a page tells whether another page follows without counting.
  const limit = bind(EVENT_PAGE_SIZE + 1);

  const rows = await db.$queryRawUnsafe<ListedEvent[]>(
    `SELECT e."id"::text AS "id", e."name", v."name" AS "venueName", e."startsAt",
            e."category"::text AS "category", v."city", v."timeZone", e."onSaleAt",
            e."queueOpensAt", e."queueClosesAt", e."demo"
     FROM "events" e JOIN "venues" v ON v."id" = e."venueId"
     WHERE ${conditions.join(" AND ")}
     ORDER BY e."startsAt", e."id"
     LIMIT ${limit}::int`,
    ...params,
  );

  const items = rows.slice(0, EVENT_PAGE_SIZE);
  const last = items.at(-1);
  const nextCursor =
    rows.length > EVENT_PAGE_SIZE && last !== undefined
      ? encodeEventCursor({ startsAt: last.startsAt, id: last.id })
      : null;
  return { items, nextCursor };
}
