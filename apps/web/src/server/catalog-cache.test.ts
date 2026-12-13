import { randomUUID } from "node:crypto";
import type { Logger } from "@ticketarena/contracts";
import { setupTestRedis } from "@ticketarena/test-infra";
import { createClient } from "redis";
import superjson from "superjson";
import { describe, expect, test } from "vitest";
import { createCatalogCache, type EventDetail, type EventList } from "./catalog-cache";

const redis = setupTestRedis();

interface LogLine {
  readonly level: "warn" | "error";
  readonly fields: object;
  readonly message: string;
}

function recordingLogger() {
  const lines: LogLine[] = [];
  const logger: Logger = {
    info: () => undefined,
    warn: (fields, message) => {
      lines.push({ level: "warn", fields, message: message ?? "" });
    },
    error: (fields, message) => {
      lines.push({ level: "error", fields, message: message ?? "" });
    },
    child: () => logger,
  };
  return { logger, lines };
}

/** The list's key since it is a page (ticket 82); written by the cache, read here. */
const EVENT_LIST_KEY = "catalog:v3:events";

const EVENTS: EventList["items"] = [
  {
    id: randomUUID(),
    name: "Concert",
    venueName: "Arena",
    startsAt: new Date("2026-02-01T19:00:00Z"),
    category: "CONCERT",
    city: "Budapest",
    timeZone: "Europe/Budapest",
    onSaleAt: new Date("2026-01-01T10:00:00Z"),
    queueOpensAt: new Date("2026-01-01T09:00:00Z"),
    queueClosesAt: new Date("2026-01-01T11:00:00Z"),
    demo: false,
  },
];

const LIST: EventList = { items: EVENTS, nextCursor: null };

/** Counts its calls, so a test sees whether the cache answered. */
function counting(answer: EventList) {
  let calls = 0;
  return {
    load: async () => {
      calls += 1;
      return answer;
    },
    calls: () => calls,
  };
}

function cacheOver(env: Record<string, string>, logger: Logger, prefix: string) {
  return createCatalogCache({
    readEnv: () => ({
      REDIS_CONNECT_TIMEOUT_MS: "2000",
      REDIS_COMMAND_TIMEOUT_MS: "2000",
      ...env,
    }),
    logger,
    prefix,
    now: () => Date.parse("2026-01-01T00:00:00Z"),
  });
}

describe("createCatalogCache", () => {
  test("an invalid CATALOG_CACHE_TTL_MS fails building the cache, naming the variable", () => {
    const { logger } = recordingLogger();

    expect(() =>
      cacheOver(
        { REDIS_URL: redis.url, CATALOG_CACHE_TTL_MS: "-5" },
        logger,
        `${redis.prefix}${randomUUID()}:`,
      ),
    ).toThrow(/CATALOG_CACHE_TTL_MS/);
  });

  test("an invalid REDIS_URL turns the cache off: loads every time and logs the variable once", async () => {
    const { logger, lines } = recordingLogger();
    const cache = cacheOver({ REDIS_URL: "not a url" }, logger, `${redis.prefix}${randomUUID()}:`);
    const source = counting(LIST);

    expect(await cache.eventList(source.load)).toEqual(LIST);
    expect(await cache.eventList(source.load)).toEqual(LIST);

    expect(source.calls()).toBe(2);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "error" });
    expect(JSON.stringify(lines[0])).toContain("REDIS_URL");
  });

  test("without REDIS_URL the cache is off: loads every time and logs nothing", async () => {
    const { logger, lines } = recordingLogger();
    const cache = cacheOver({}, logger, `${redis.prefix}${randomUUID()}:`);
    const source = counting(LIST);

    await cache.eventList(source.load);
    await cache.eventList(source.load);

    expect(source.calls()).toBe(2);
    expect(lines).toEqual([]);
  });

  test("a Redis that refuses the command (wrong password) is skipped like an outage", async () => {
    const { logger, lines } = recordingLogger();
    const wrongPassword = new URL(redis.url);
    wrongPassword.username = "no-such-user";
    wrongPassword.password = "wrong";
    const cache = cacheOver(
      { REDIS_URL: wrongPassword.toString() },
      logger,
      `${redis.prefix}${randomUUID()}:`,
    );
    const source = counting(LIST);

    expect(await cache.eventList(source.load)).toEqual(LIST);

    expect(source.calls()).toBe(1);
    expect(lines.filter((line) => line.message.includes("catalog cache skipped"))).toHaveLength(1);
  });

  test("an entry of another shape is a miss and is replaced by the loaded answer", async () => {
    const { logger } = recordingLogger();
    const prefix = `${redis.prefix}${randomUUID()}:`;
    const client = createClient({ url: redis.url });
    await client.connect();
    try {
      await client.set(`${prefix}${EVENT_LIST_KEY}`, JSON.stringify([{ title: "old shape" }]));
      const cache = cacheOver({ REDIS_URL: redis.url }, logger, prefix);
      const source = counting(LIST);

      expect(await cache.eventList(source.load)).toEqual(LIST);
      expect(await cache.eventList(source.load)).toEqual(LIST);

      expect(source.calls()).toBe(1);
      expect(await client.pTTL(`${prefix}${EVENT_LIST_KEY}`)).toBeGreaterThan(0);
    } finally {
      client.destroy();
    }
  });

  test.each([
    ["before events had a start", "catalog:"],
    ["before the list was a page", "catalog:v2:"],
  ])("an answer stored under the keys used %s is never served", async (_when, oldKeys) => {
    const { logger } = recordingLogger();
    const prefix = `${redis.prefix}${randomUUID()}:`;
    const [listed] = EVENTS;
    if (listed === undefined) {
      throw new Error("EVENTS is empty");
    }
    const detail: EventDetail = { ...listed, sections: [] };
    // Fresh entries in the cache's own envelope, even of today's shape: only the key tells them
    // apart, so a deploy never serves what an earlier version stored.
    const entry = (value: unknown) =>
      superjson.stringify({ expiresAt: Date.parse("2027-01-01T00:00:00Z"), value });
    const client = createClient({ url: redis.url });
    await client.connect();
    try {
      await client.set(
        `${prefix}${oldKeys}events`,
        entry({ items: [{ ...listed, name: "Stale" }], nextCursor: null }),
      );
      await client.set(
        `${prefix}${oldKeys}event:${listed.id}`,
        entry({ ...detail, name: "Stale" }),
      );
      const cache = cacheOver({ REDIS_URL: redis.url }, logger, prefix);
      const list = counting(LIST);

      expect(await cache.eventList(list.load)).toEqual(LIST);
      expect(await cache.eventDetail(listed.id, async () => detail)).toEqual(detail);

      expect(list.calls()).toBe(1);
    } finally {
      client.destroy();
    }
  });

  test("a load that fails is rethrown and stores nothing", async () => {
    const { logger } = recordingLogger();
    const prefix = `${redis.prefix}${randomUUID()}:`;
    const cache = cacheOver({ REDIS_URL: redis.url }, logger, prefix);
    const failure = new Error("not found");

    await expect(cache.eventDetail(randomUUID(), () => Promise.reject(failure))).rejects.toBe(
      failure,
    );

    const client = createClient({ url: redis.url });
    await client.connect();
    try {
      expect(await client.keys(`${prefix}*`)).toEqual([]);
    } finally {
      client.destroy();
    }
  });
});
