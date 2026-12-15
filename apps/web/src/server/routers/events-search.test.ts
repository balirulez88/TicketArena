import { randomUUID } from "node:crypto";
import { DEFAULT_BOOKING_TIMEOUTS } from "@ticketarena/booking";
import { NOW, testClients, withClient } from "@ticketarena/booking/testing";
import { silentLogger } from "@ticketarena/contracts";
import type { EventCategory, PrismaClient, SeatStatus } from "@ticketarena/db";
import { setupTestDatabase } from "@ticketarena/test-infra";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import { TRPCError } from "@trpc/server";
import superjson from "superjson";
import { beforeAll, describe, expect, test } from "vitest";
import { noAccountLimits } from "../testing/account-limits";
import { noAuthCookie } from "../testing/auth-cookie";
import { rejectionOf, WIRE_URL, wireFetch } from "../testing/wire-client";
import type { TRPCContext } from "../trpc";
import { type AppRouter, appRouter, createCaller } from "./_app";

// Its own catalog, built here rather than seeded, so each filter's expected answer is known.
// Read-only after `beforeAll`: the tests run shuffled and none writes.
const database = setupTestDatabase();
const { db } = testClients(database);

function context(): TRPCContext {
  return {
    now: () => NOW,
    principal: { kind: "guest", sessionId: "0123456789abcdef0123456789abcdef" },
    isAdmin: false,
    authCookie: noAuthCookie,
    accountLimits: noAccountLimits,
    bookingTimeouts: DEFAULT_BOOKING_TIMEOUTS,
    db,
    logger: silentLogger,
    metrics: () => ({ increment: async () => undefined }),
    metricsReader: () => {
      throw new Error("metrics are not read here");
    },
    metricsReset: () => {
      throw new Error("metrics are not reset here");
    },
    workerHealth: () => {
      throw new Error("worker health is not read here");
    },
    catalogLimit: async () => ({ allowed: true }),
    rateLimiter: () => {
      throw new Error("nothing is rate-limited here");
    },
    queueStore: () => Promise.reject(new Error("the queue is not used here")),
    random: { next: () => 0 },
    admissionTokens: {
      issue: () => Promise.reject(new Error("admission is not used here")),
      read: () => Promise.reject(new Error("admission is not used here")),
    },
  };
}

function caller() {
  return createCaller(context());
}

/**
 * A client of the real router over the same fetch handler as the API route (spec seam 1): input
 * travels as a GET query, dates and cursors through superjson, and a refusal through the error
 * formatter, exactly as the browser sees them.
 */
function wire() {
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: WIRE_URL,
        transformer: superjson,
        fetch: wireFetch(appRouter, () => context()),
      }),
    ],
  });
}

interface VenueFixture {
  readonly name: string;
  readonly city: string;
  readonly timeZone: string;
}

const VENUES: readonly VenueFixture[] = [
  { name: "Riverside Hall", city: "Budapest", timeZone: "Europe/Budapest" },
  { name: "Nemzeti Színház", city: "Budapest", timeZone: "Europe/Budapest" },
  { name: "Thames Arena", city: "London", timeZone: "Europe/London" },
  { name: "Tokyo Dome", city: "Tokyo", timeZone: "Asia/Tokyo" },
  { name: "Szeged Stage", city: "Szeged", timeZone: "Europe/Budapest" },
  { name: "Paging Hall", city: "Pagingtown", timeZone: "Europe/Budapest" },
];

interface EventFixture {
  readonly name: string;
  readonly venue: string;
  readonly category: EventCategory;
  readonly startsAt: string;
  /** The seats' statuses; `HELD_EXPIRED` / `HELD_LIVE` are `HELD` by an expired / a live hold. */
  readonly seats?: readonly (SeatStatus | "HELD_EXPIRED" | "HELD_LIVE")[];
}

// NOW is 2027-03-01T12:00Z. "Midnight Taiko" starts at 00:30 on 11 March in Tokyo, which is still
// 10 March in UTC; no other event falls on 10 or 11 March in its venue's zone.
const SEARCHED: readonly EventFixture[] = [
  {
    name: "Riverside Jazz Night",
    venue: "Riverside Hall",
    category: "CONCERT",
    startsAt: "2027-03-05T19:00:00.000Z",
  },
  {
    name: "Élő Jazz Est",
    venue: "Riverside Hall",
    category: "CONCERT",
    startsAt: "2027-03-08T19:00:00.000Z",
  },
  {
    name: "Hamlet",
    venue: "Nemzeti Színház",
    category: "THEATRE",
    startsAt: "2027-03-06T18:00:00.000Z",
  },
  {
    name: "Derby Day",
    venue: "Thames Arena",
    category: "SPORT",
    startsAt: "2027-03-07T15:00:00.000Z",
  },
  {
    name: "London Jazz Club",
    venue: "Thames Arena",
    category: "CONCERT",
    startsAt: "2027-03-12T20:00:00.000Z",
  },
  {
    name: "Midnight Taiko",
    venue: "Tokyo Dome",
    category: "CONCERT",
    startsAt: "2027-03-10T15:30:00.000Z",
  },
  {
    name: "Past Jazz",
    venue: "Riverside Hall",
    category: "CONCERT",
    startsAt: "2027-02-20T19:00:00.000Z",
  },
];

const AVAILABILITY: readonly EventFixture[] = [
  {
    name: "Expired Hold Show",
    venue: "Szeged Stage",
    category: "OTHER",
    startsAt: "2027-06-01T18:00:00.000Z",
    seats: ["SOLD", "HELD_EXPIRED", "IN_CHECKOUT"],
  },
  {
    name: "Sold Out Show",
    venue: "Szeged Stage",
    category: "OTHER",
    startsAt: "2027-06-02T18:00:00.000Z",
    seats: ["SOLD", "SOLD"],
  },
  {
    name: "Checkout Show",
    venue: "Szeged Stage",
    category: "OTHER",
    startsAt: "2027-06-03T18:00:00.000Z",
    seats: ["SOLD", "IN_CHECKOUT", "IN_CHECKOUT"],
  },
  {
    name: "Live Hold Show",
    venue: "Szeged Stage",
    category: "OTHER",
    startsAt: "2027-06-04T18:00:00.000Z",
    seats: ["SOLD", "HELD_LIVE"],
  },
  {
    name: "Open Show",
    venue: "Szeged Stage",
    category: "OTHER",
    startsAt: "2027-06-05T18:00:00.000Z",
    seats: ["SOLD", "AVAILABLE"],
  },
];

// 25 events in five groups that share a start, so the cursor's id half is what separates them.
const PAGED: readonly EventFixture[] = Array.from({ length: 25 }, (_, index) => ({
  name: `Paged Event ${String(index + 1).padStart(2, "0")}`,
  venue: "Paging Hall",
  category: "OTHER",
  startsAt: new Date(Date.UTC(2027, 3, 1 + Math.floor(index / 5), 18)).toISOString(),
}));

async function createVenue(prisma: PrismaClient, fixture: VenueFixture): Promise<string> {
  const venue = await prisma.venue.create({ data: fixture });
  const section = await prisma.section.create({
    data: { venueId: venue.id, name: "Main", priceMinor: 5_000 },
  });
  await prisma.row.create({ data: { sectionId: section.id, label: "A" } });
  return venue.id;
}

async function createEvent(
  prisma: PrismaClient,
  venueId: string,
  fixture: EventFixture,
): Promise<void> {
  const startsAt = new Date(fixture.startsAt);
  const event = await prisma.event.create({
    data: {
      venueId,
      name: fixture.name,
      category: fixture.category,
      startsAt,
      onSaleAt: new Date("2027-01-01T10:00:00.000Z"),
      queueOpensAt: new Date("2027-01-01T09:55:00.000Z"),
      queueClosesAt: new Date("2027-01-01T11:00:00.000Z"),
    },
  });
  const row = await prisma.row.findFirstOrThrow({ where: { section: { venueId } } });
  const seats = fixture.seats ?? ["AVAILABLE"];
  for (const [index, status] of seats.entries()) {
    const held = status === "HELD_EXPIRED" || status === "HELD_LIVE";
    const hold = held
      ? await prisma.hold.create({
          data: {
            eventId: event.id,
            sessionId: randomUUID(),
            buyerKey: randomUUID(),
            correlationId: randomUUID(),
            // Lazy expiry: an expired hold's seat is still HELD until the sweeper runs.
            holdExpiresAt: new Date(NOW.getTime() + (status === "HELD_LIVE" ? 60_000 : -60_000)),
          },
        })
      : undefined;
    await prisma.seat.create({
      data: {
        eventId: event.id,
        rowId: row.id,
        number: index + 1,
        status: held ? "HELD" : status,
        holdId: hold?.id ?? null,
      },
    });
  }
}

beforeAll(async () => {
  await withClient(database, async (prisma) => {
    const venueIds = new Map<string, string>();
    for (const venue of VENUES) {
      venueIds.set(venue.name, await createVenue(prisma, venue));
    }
    for (const event of [...SEARCHED, ...AVAILABILITY, ...PAGED]) {
      await createEvent(prisma, venueIds.get(event.venue) ?? "", event);
    }
  });
});

type ListInput = Parameters<ReturnType<typeof caller>["events"]["list"]>[0];

/** The names `events.list` answers for `input`, over every page. */
async function namesOf(input: ListInput = {}): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await caller().events.list({ ...input, cursor });
    names.push(...page.items.map((event) => event.name));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return names;
}

async function failureOf(input: ListInput): Promise<unknown> {
  return caller()
    .events.list(input)
    .then(
      () => undefined,
      (error: unknown) => error,
    );
}

describe("events.list search", () => {
  test("q matches event names regardless of case", async () => {
    expect(await namesOf({ q: "jazz" })).toEqual([
      "Riverside Jazz Night",
      "Élő Jazz Est",
      "London Jazz Club",
    ]);
    expect(await namesOf({ q: "RIVERSIDE jazz" })).toEqual(["Riverside Jazz Night"]);
  });

  test("q matches event and venue names regardless of accents", async () => {
    expect(await namesOf({ q: "szinhaz" })).toEqual(["Hamlet"]);
    expect(await namesOf({ q: "elo jazz" })).toEqual(["Élő Jazz Est"]);
    expect(await namesOf({ q: "Thames" })).toEqual(["Derby Day", "London Jazz Club"]);
  });

  test("category, city and their combination with q and dates filter the list", async () => {
    expect(await namesOf({ category: "THEATRE" })).toEqual(["Hamlet"]);
    expect(await namesOf({ city: "London" })).toEqual(["Derby Day", "London Jazz Club"]);
    expect(await namesOf({ city: "london" })).toEqual(["Derby Day", "London Jazz Club"]);
    expect(await namesOf({ category: "CONCERT", city: "Budapest" })).toEqual([
      "Riverside Jazz Night",
      "Élő Jazz Est",
    ]);
    expect(
      await namesOf({ q: "jazz", category: "CONCERT", city: "London", from: "2027-03-12" }),
    ).toEqual(["London Jazz Club"]);
    expect(await namesOf({ q: "jazz", city: "Tokyo" })).toEqual([]);
  });

  test("from and to are inclusive local dates", async () => {
    expect(await namesOf({ from: "2027-03-06", to: "2027-03-08" })).toEqual([
      "Hamlet",
      "Derby Day",
      "Élő Jazz Est",
    ]);
    expect(await namesOf({ to: "2027-03-05" })).toEqual(["Riverside Jazz Night"]);
  });

  test("past events are never listed", async () => {
    expect(await namesOf({ q: "past" })).toEqual([]);
    expect(await namesOf({ from: "2027-02-01", to: "2027-02-28" })).toEqual([]);
    expect(await namesOf()).not.toContain("Past Jazz");
  });

  test("a past event's page stays reachable by its link", async () => {
    const past = await db().event.findUniqueOrThrow({ where: { name: "Past Jazz" } });

    expect((await caller().events.get({ eventId: past.id })).name).toBe("Past Jazz");
  });
});

describe("events.list date range in the venue's time zone", () => {
  test("an event just after local midnight is in that local day's range, not its UTC day's", async () => {
    expect(await namesOf({ from: "2027-03-11", to: "2027-03-11" })).toEqual(["Midnight Taiko"]);
    expect(await namesOf({ from: "2027-03-10", to: "2027-03-10" })).toEqual([]);
  });
});

describe("events.list availableOnly", () => {
  test("keeps an expired hold's seat as free, drops sold-out, in-checkout and live-held events", async () => {
    expect(await namesOf({ city: "Szeged", availableOnly: true })).toEqual([
      "Expired Hold Show",
      "Open Show",
    ]);
    expect(await namesOf({ city: "Szeged", availableOnly: false })).toHaveLength(5);
  });
});

describe("events.list paging", () => {
  test("pages of 20 return every event exactly once in (startsAt, id) order", async () => {
    const first = await caller().events.list({});
    expect(first.items).toHaveLength(20);
    expect(first.nextCursor).toEqual(expect.any(String));

    const listed: { id: string; startsAt: Date }[] = [];
    let cursor: string | undefined;
    do {
      const page = await caller().events.list({ cursor });
      listed.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);

    const future = await db().event.findMany({
      where: { startsAt: { gt: NOW } },
      orderBy: [{ startsAt: "asc" }, { id: "asc" }],
    });
    expect(future.length).toBeGreaterThan(30);
    expect(listed.map((event) => event.id)).toEqual(future.map((event) => event.id));
    expect(new Set(listed.map((event) => event.id)).size).toBe(listed.length);
  });

  test("a filtered list pages with its filter", async () => {
    const first = await caller().events.list({ city: "Pagingtown" });
    expect(first.items).toHaveLength(20);
    const second = await caller().events.list({
      city: "Pagingtown",
      cursor: first.nextCursor ?? "",
    });

    expect(second.items.map((event) => event.name)).toEqual([
      ...new Set(second.items.map((event) => event.name)),
    ]);
    expect(second.items).toHaveLength(5);
    expect(second.nextCursor).toBeNull();
  });

  test.each([
    ["not base64 at all", "%%%"],
    ["base64 of something else", Buffer.from("hello").toString("base64url")],
    ["the right shape with a bad date", Buffer.from('["nope","x"]').toString("base64url")],
  ])("a cursor that is %s is BAD_REQUEST naming cursor", async (_label, cursor) => {
    const failure = await failureOf({ cursor });

    expect(failure).toBeInstanceOf(TRPCError);
    expect(failure).toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("cursor"),
    });
  });
});

describe("events.list input validation", () => {
  test.each([
    ["from", { from: "2027-13-01" }],
    ["to", { to: "11 March" }],
    ["from", { from: "0000-01-01" }],
    ["to", { to: "0000-12-31" }],
    ["category", { category: "OPERA" }],
    ["q", { q: "x".repeat(201) }],
  ])("an invalid %s is BAD_REQUEST naming the field", async (field, input) => {
    // Built as unknown: the point is what the API does with input a client should not send.
    const failure = await failureOf(input as unknown as ListInput);

    expect(failure).toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining(field),
    });
  });
});

/** The names the API answers over the wire for `input`, over every page. */
async function wireNamesOf(input: ListInput = {}): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await wire().events.list.query({ ...input, cursor });
    names.push(...page.items.map((event) => event.name));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return names;
}

describe("events.list over the wire", () => {
  test("search, category, city and local-date filters answer as through the caller", async () => {
    expect(await wireNamesOf({ q: "jazz" })).toEqual([
      "Riverside Jazz Night",
      "Élő Jazz Est",
      "London Jazz Club",
    ]);
    expect(await wireNamesOf({ q: "jazz", city: "Tokyo" })).toEqual([]);
    expect(await wireNamesOf({ from: "2027-03-06", to: "2027-03-08" })).toEqual([
      "Hamlet",
      "Derby Day",
      "Élő Jazz Est",
    ]);
    expect(await wireNamesOf({ from: "2027-03-11", to: "2027-03-11" })).toEqual(["Midnight Taiko"]);
    expect(await wireNamesOf({ city: "Szeged", availableOnly: true })).toEqual([
      "Expired Hold Show",
      "Open Show",
    ]);
    expect(await wireNamesOf()).not.toContain("Past Jazz");
  });

  test("pages through every future event once, with dates arriving as dates", async () => {
    const listed: { id: string; startsAt: Date }[] = [];
    let cursor: string | undefined;
    do {
      const page = await wire().events.list.query({ cursor });
      listed.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);

    const future = await db().event.findMany({
      where: { startsAt: { gt: NOW } },
      orderBy: [{ startsAt: "asc" }, { id: "asc" }],
    });
    expect(listed.map((event) => event.id)).toEqual(future.map((event) => event.id));
    expect(listed.every((event) => event.startsAt instanceof Date)).toBe(true);
  });

  test.each([
    ["from", { from: "2027-13-01" }],
    ["from", { from: "0000-01-01" }],
    ["to", { to: "0000-12-31" }],
    ["category", { category: "OPERA" }],
    ["cursor", { cursor: "%%%" }],
    [
      "cursor",
      {
        cursor: Buffer.from(
          JSON.stringify(["0000-06-01T00:00:00.000Z", "00000000-0000-4000-8000-000000000001"]),
        ).toString("base64url"),
      },
    ],
  ])("an invalid %s reaches the browser as BAD_REQUEST naming the field", async (field, input) => {
    const error = await rejectionOf<AppRouter>(
      // Built as unknown: the point is what the API does with input a client should not send.
      wire().events.list.query(input as unknown as ListInput),
    );

    expect(error.data?.code).toBe("BAD_REQUEST");
    expect(error.message).toContain(field);
  });
});
