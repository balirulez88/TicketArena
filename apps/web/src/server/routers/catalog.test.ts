import { randomUUID } from "node:crypto";
import { DEFAULT_BOOKING_TIMEOUTS } from "@ticketarena/booking";
import { NOW, testClients, withClient } from "@ticketarena/booking/testing";
import { type Logger, silentLogger } from "@ticketarena/contracts";
import { seedCatalog } from "@ticketarena/db/seed";
import {
  loadTestEnv,
  type RedisStandInMode,
  setupRedisStandIn,
  setupTestDatabase,
} from "@ticketarena/test-infra";
import { TRPCError } from "@trpc/server";
import { createClient } from "redis";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { type CatalogCache, createCatalogCache } from "../catalog-cache";
import { noAccountLimits } from "../testing/account-limits";
import { noAuthCookie } from "../testing/auth-cookie";
import type { TRPCContext } from "../trpc";
import { createCaller } from "./_app";
import { eventDetailOutput, eventListOutput } from "./catalog-schemas";

// Runs in declaration order and shuffled (vitest.config.ts): no test may rely on another's writes.
const database = setupTestDatabase();
const { db } = testClients(database);
// The cache tests reach the real test Redis through a stand-in they can stop or hang (ticket 80).
const standIn = setupRedisStandIn();
const { redisUrl } = loadTestEnv();

function caller(
  overrides: Partial<Pick<TRPCContext, "db" | "logger" | "catalogCache" | "now">> = {},
) {
  return createCaller({
    now: () => NOW,
    principal: { kind: "guest", sessionId: "0123456789abcdef0123456789abcdef" },
    isAdmin: false,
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
    authCookie: noAuthCookie,
    accountLimits: noAccountLimits,
    admissionTokens: {
      issue: () => Promise.reject(new Error("admission is not used here")),
      read: () => Promise.reject(new Error("admission is not used here")),
    },
    ...overrides,
  });
}

const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";

beforeAll(async () => {
  await withClient(database, (seeding) => seedCatalog(seeding, NOW));
});

/** Every seat of the event back to the seeded state, so a test asserts only what it set up. */
async function resetSeats(eventId: string): Promise<void> {
  await db().seat.updateMany({
    where: { eventId },
    data: { status: "AVAILABLE", holdId: null, claimBuyerKey: null },
  });
}

describe("events.list", () => {
  test("lists seeded events by start with their venue and one demo event", async () => {
    const { items: events, nextCursor } = await caller().events.list();

    expect(nextCursor).toBeNull();
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events.filter((event) => event.demo)).toHaveLength(1);
    expect(events.map((event) => event.startsAt.getTime())).toEqual(
      events.map((event) => event.startsAt.getTime()).sort((a, b) => a - b),
    );
    expect(events[0]).toMatchObject({
      id: expect.any(String),
      name: expect.any(String),
      venueName: expect.any(String),
      queueOpensAt: expect.any(Date),
      queueClosesAt: expect.any(Date),
    });
  });

  test("returns each event's start, category, city and venue time zone", async () => {
    const { items: events } = await caller().events.list();
    const stored = await db().event.findMany({ include: { venue: true } });

    expect(events).toHaveLength(stored.length);
    for (const event of events) {
      const row = stored.find((candidate) => candidate.id === event.id);
      expect(event).toMatchObject({
        startsAt: row?.startsAt,
        category: row?.category,
        city: row?.venue.city,
        timeZone: row?.venue.timeZone,
      });
    }
    expect(new Set(events.map((event) => event.timeZone)).size).toBeGreaterThanOrEqual(2);
  });
});

describe("events.get", () => {
  test("returns the event's start, category, city and venue time zone", async () => {
    const stored = await db().event.findMany({ include: { venue: true } });

    for (const row of stored) {
      expect(await caller().events.get({ eventId: row.id })).toMatchObject({
        startsAt: row.startsAt,
        category: row.category,
        city: row.venue.city,
        timeZone: row.venue.timeZone,
      });
    }
  });

  test("returns the event with the price of each section in minor units", async () => {
    const [first] = (await caller().events.list()).items;
    const event = await caller().events.get({ eventId: first?.id ?? "" });

    expect(event.id).toBe(first?.id);
    expect(event.sections.length).toBeGreaterThan(0);
    for (const section of event.sections) {
      expect(Number.isInteger(section.priceMinor)).toBe(true);
      expect(section.currency).toBe("EUR");
    }
  });

  test("an unknown event id is NOT_FOUND", async () => {
    await expect(caller().events.get({ eventId: UNKNOWN_ID })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("a malformed event id is rejected naming the field", async () => {
    const failure = await caller()
      .events.get({ eventId: "nope" })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TRPCError);
    expect(failure).toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("eventId"),
    });
  });
});

describe("seats.map", () => {
  test("returns every seat of the event with status, section, row, number and section price", async () => {
    const [first] = (await caller().events.list()).items;
    const eventId = first?.id ?? "";
    await resetSeats(eventId);
    const seatCount = await db().seat.count({ where: { eventId } });

    const map = await caller().seats.map({ eventId });

    expect(map.eventId).toBe(eventId);
    expect(map.seats).toHaveLength(seatCount);
    expect(map.seats.filter((seat) => seat.status !== "AVAILABLE")).toEqual([]);
    expect(map.seats[0]).toEqual({
      id: expect.any(String),
      section: expect.any(String),
      row: expect.any(String),
      number: expect.any(Number),
      status: "AVAILABLE",
      priceMinor: expect.any(Number),
      currency: "EUR",
    });
  });

  test("reflects a seat that is no longer available", async () => {
    const [first] = (await caller().events.list()).items;
    const eventId = first?.id ?? "";
    await resetSeats(eventId);
    // Chosen explicitly: the last seat in map order.
    const seat = (await caller().seats.map({ eventId })).seats.at(-1);
    if (seat === undefined) {
      throw new Error("the event has no seats");
    }
    await db().seat.update({ where: { id: seat.id }, data: { status: "SOLD" } });

    try {
      const map = await caller().seats.map({ eventId });

      expect(map.seats.find((candidate) => candidate.id === seat.id)?.status).toBe("SOLD");
      expect(map.seats.filter((candidate) => candidate.status === "SOLD")).toHaveLength(1);
    } finally {
      await resetSeats(eventId);
    }
  });

  test("an unknown event id is NOT_FOUND", async () => {
    await expect(caller().seats.map({ eventId: UNKNOWN_ID })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

const CACHE_TTL_MS = 60_000;
// Roomy enough for a loaded machine: a spurious timeout would turn a cache hit into a query.
const REDIS_TIMEOUT_MS = 2000;

interface Cached {
  /** Calls the procedures made to the database client; a cache hit makes none. */
  readonly dbCalls: () => number;
  /** Moves the cache's clock; the expiry is never waited for. */
  readonly advance: (ms: number) => void;
  readonly skipLogs: () => readonly string[];
  readonly keys: () => Promise<string[]>;
  /** A caller over the cache; `now` is the request's clock, the procedures' `ctx.now`. */
  readonly call: (now?: Date) => ReturnType<typeof caller>;
}

/** A caller over a fresh cache with its own key namespace and clock, counting database calls. */
function cachedCaller(): Cached {
  let clock = NOW.getTime();
  let dbCalls = 0;
  const warnings: string[] = [];
  const logger: Logger = {
    info: () => undefined,
    warn: (_fields, message) => {
      warnings.push(message ?? "");
    },
    error: () => undefined,
    child: () => logger,
  };
  const prefix = `${standIn.prefix}${randomUUID()}:`;
  const catalogCache: CatalogCache = createCatalogCache({
    readEnv: () => ({
      REDIS_URL: standIn.url,
      REDIS_CONNECT_TIMEOUT_MS: String(REDIS_TIMEOUT_MS),
      REDIS_COMMAND_TIMEOUT_MS: String(REDIS_TIMEOUT_MS),
      CATALOG_CACHE_TTL_MS: String(CACHE_TTL_MS),
    }),
    logger,
    prefix,
    now: () => clock,
  });
  const counted = () => {
    dbCalls += 1;
    return db();
  };
  return {
    dbCalls: () => dbCalls,
    advance: (ms) => {
      clock += ms;
    },
    skipLogs: () => warnings.filter((message) => message.includes("catalog cache skipped")),
    keys: () => keysUnder(prefix),
    call: (now = NOW) => caller({ db: counted, logger, catalogCache, now: () => now }),
  };
}

/** The keys under `prefix` in the real test Redis, read directly rather than through the cache. */
async function keysUnder(prefix: string): Promise<string[]> {
  const client = createClient({ url: redisUrl });
  await client.connect();
  try {
    return await client.keys(`${prefix}*`);
  } finally {
    client.destroy();
  }
}

async function firstEventId(): Promise<string> {
  return (await db().event.findFirstOrThrow({ orderBy: { name: "asc" } })).id;
}

/** Renames the event for the duration of `work`, so the test sees whether Postgres was read. */
async function renamed<T>(eventId: string, work: (name: string) => Promise<T>): Promise<T> {
  const original = await db().event.findUniqueOrThrow({ where: { id: eventId } });
  const name = `${original.name} (renamed ${randomUUID()})`;
  await db().event.update({ where: { id: eventId }, data: { name } });
  try {
    return await work(name);
  } finally {
    await db().event.update({ where: { id: eventId }, data: { name: original.name } });
  }
}

beforeEach(async () => {
  await standIn.setMode("forward");
});

describe("the catalog read-through cache", () => {
  test("a second events.list within the expiry is answered without a database query", async () => {
    const cache = cachedCaller();

    const first = await cache.call().events.list();
    cache.advance(CACHE_TTL_MS - 1);
    const second = await cache.call().events.list();

    expect(cache.dbCalls()).toBe(1);
    expect(second).toEqual(first);
  });

  test("only the unfiltered first page is cached: filtered queries and later pages read Postgres", async () => {
    const cache = cachedCaller();
    const unfiltered = await caller().events.list();

    expect(await cache.call().events.list()).toEqual(unfiltered);
    expect(await cache.call().events.list({})).toEqual(unfiltered);
    expect(cache.dbCalls()).toBe(1);

    const concerts = await cache.call().events.list({ category: "CONCERT" });
    await cache.call().events.list({ category: "CONCERT" });
    await cache.call().events.list({ availableOnly: true });
    await cache.call().events.list({ availableOnly: true });

    expect(concerts.items.length).toBeGreaterThan(0);
    expect(concerts.items.every((event) => event.category === "CONCERT")).toBe(true);
    expect(cache.dbCalls()).toBe(5);
    expect(await cache.keys()).toEqual([expect.stringMatching(/catalog:v3:events$/)]);
  });

  test("a second events.get of one event within the expiry is answered without a database query", async () => {
    const cache = cachedCaller();
    const eventId = await firstEventId();

    const first = await cache.call().events.get({ eventId });
    const second = await cache.call().events.get({ eventId });

    expect(cache.dbCalls()).toBe(1);
    expect(second).toEqual(first);
  });

  test("events.get caches each event under its own key", async () => {
    const cache = cachedCaller();
    const [a, b] = (await caller().events.list()).items;
    if (a === undefined || b === undefined) {
      throw new Error("the seed has fewer than two events");
    }

    expect((await cache.call().events.get({ eventId: a.id })).id).toBe(a.id);
    expect((await cache.call().events.get({ eventId: b.id })).id).toBe(b.id);

    expect(cache.dbCalls()).toBe(2);
  });

  test("a stored page that lists an event started since is reloaded within the expiry, full and in order", async () => {
    const cache = cachedCaller();
    const stored = await cache.call().events.list();
    const [started] = stored.items;
    if (started === undefined) {
      throw new Error("the seed has no future event");
    }
    // Still within the expiry: the cache's clock has not moved, only the request's has.
    const later = new Date(started.startsAt.getTime() + 1);

    const page = await cache.call(later).events.list();
    const expected = await caller({ now: () => later }).events.list();

    expect(cache.dbCalls()).toBe(2);
    expect(page.items.map((event) => event.id)).not.toContain(started.id);
    expect(page).toEqual(expected);
    expect(page.items.every((event) => event.startsAt > later)).toBe(true);

    // The reloaded page replaced the stored one, so the next request is a hit again.
    expect(await cache.call(later).events.list()).toEqual(page);
    expect(cache.dbCalls()).toBe(2);
  });

  test("after the expiry events.list reads Postgres again and returns the changed catalog", async () => {
    const cache = cachedCaller();
    const eventId = await firstEventId();
    await cache.call().events.list();

    await renamed(eventId, async (name) => {
      const stale = (await cache.call().events.list()).items;
      expect(stale.find((event) => event.id === eventId)?.name).not.toBe(name);

      cache.advance(CACHE_TTL_MS);
      const fresh = (await cache.call().events.list()).items;
      expect(fresh.find((event) => event.id === eventId)?.name).toBe(name);
    });
    expect(cache.dbCalls()).toBe(2);
  });

  test("after the expiry events.get reads Postgres again and returns the changed event", async () => {
    const cache = cachedCaller();
    const eventId = await firstEventId();
    await cache.call().events.get({ eventId });

    await renamed(eventId, async (name) => {
      expect((await cache.call().events.get({ eventId })).name).not.toBe(name);

      cache.advance(CACHE_TTL_MS);
      expect((await cache.call().events.get({ eventId })).name).toBe(name);
    });
    expect(cache.dbCalls()).toBe(2);
  });

  test("events.get of an unknown event is NOT_FOUND and stores nothing", async () => {
    const cache = cachedCaller();
    await cache.call().events.list();
    const stored = await cache.keys();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(cache.call().events.get({ eventId: UNKNOWN_ID })).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: expect.stringContaining(UNKNOWN_ID),
      });
    }

    expect(cache.dbCalls()).toBe(3);
    expect(await cache.keys()).toEqual(stored);
  });

  test("cached answers pass the output schemas after a round trip through Redis, dates as dates", async () => {
    const cache = cachedCaller();
    const eventId = await firstEventId();
    const list = await cache.call().events.list();
    const detail = await cache.call().events.get({ eventId });

    const cachedList = await cache.call().events.list();
    const cachedDetail = await cache.call().events.get({ eventId });

    expect(cache.dbCalls()).toBe(2);
    expect(eventListOutput.parse(cachedList)).toEqual(list);
    expect(eventDetailOutput.parse(cachedDetail)).toEqual(detail);
    expect(cachedList.items[0]?.onSaleAt).toBeInstanceOf(Date);
    expect(cachedDetail.queueOpensAt).toBeInstanceOf(Date);
    expect(cachedDetail.queueClosesAt).toBeInstanceOf(Date);
  });

  const OUTAGES: readonly RedisStandInMode[] = ["closed", "silent"];

  describe.each(OUTAGES)("with Redis %s", (outage) => {
    test("both procedures return the database answer and log one skip per request", async () => {
      const cache = cachedCaller();
      const eventId = await firstEventId();
      const expectedList = await caller().events.list();
      const expectedDetail = await caller().events.get({ eventId });
      await standIn.setMode(outage);

      expect(await cache.call().events.list()).toEqual(expectedList);
      expect(await cache.call().events.get({ eventId })).toEqual(expectedDetail);

      expect(cache.dbCalls()).toBe(2);
      expect(cache.skipLogs()).toHaveLength(2);
    });

    test("a cached answer is not needed: Postgres answers until Redis is back", async () => {
      const cache = cachedCaller();
      await cache.call().events.list();
      await standIn.setMode(outage);

      await cache.call().events.list();
      await standIn.setMode("forward");
      await cache.call().events.list();

      // The outage call read Postgres; the call after it found the answer stored before it.
      expect(cache.dbCalls()).toBe(2);
      expect(cache.skipLogs()).toHaveLength(1);
    });
  });
});
