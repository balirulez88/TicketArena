import { randomUUID } from "node:crypto";
import type { Logger } from "@ticketarena/contracts";
import { setupTestRedis } from "@ticketarena/test-infra";
import { createClient } from "redis";
import { describe, expect, test } from "vitest";
import { createCatalogCache, type EventList } from "./catalog-cache";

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

const LIST: EventList = [
  {
    id: randomUUID(),
    name: "Concert",
    venueName: "Arena",
    onSaleAt: new Date("2026-01-01T10:00:00Z"),
    queueOpensAt: new Date("2026-01-01T09:00:00Z"),
    queueClosesAt: new Date("2026-01-01T11:00:00Z"),
    demo: false,
  },
];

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
      await client.set(`${prefix}catalog:events`, JSON.stringify([{ title: "old shape" }]));
      const cache = cacheOver({ REDIS_URL: redis.url }, logger, prefix);
      const source = counting(LIST);

      expect(await cache.eventList(source.load)).toEqual(LIST);
      expect(await cache.eventList(source.load)).toEqual(LIST);

      expect(source.calls()).toBe(1);
      expect(await client.pTTL(`${prefix}catalog:events`)).toBeGreaterThan(0);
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
