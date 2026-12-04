import { randomUUID } from "node:crypto";
import { NOW, testClients, withClient } from "@ticketarena/booking/testing";
import type { Logger } from "@ticketarena/contracts";
import type { TransactionClient } from "@ticketarena/db";
import { seedCatalog } from "@ticketarena/db/seed";
import {
  setupEmptyTestDatabase,
  setupTestDatabase,
  setupTestUpstash,
} from "@ticketarena/test-infra";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createCatalogLimit } from "./catalog-rate-limit";
import { createSeatMapStream, type SeatMapStreamConfig } from "./seat-map-stream";
import { SseClient, type SseMessage } from "./testing/sse-client";

const database = setupTestDatabase();
const empty = setupEmptyTestDatabase();
/** Migrated but without any event: a read that gets through finds the event unknown. */
const lost = setupTestDatabase();
const upstash = setupTestUpstash();
const { db } = testClients(database);

let eventId = "";
let seatId = "";
let logs: string[] = [];
const disconnects: AbortController[] = [];

const logger: Logger = {
  info: (fields, message) => logs.push(JSON.stringify({ fields, message })),
  warn: (fields, message) => logs.push(JSON.stringify({ fields, message })),
  error: (fields, message) => logs.push(JSON.stringify({ fields, message })),
  child: () => logger,
};

beforeAll(async () => {
  await withClient(database, async (seeding) => {
    await seedCatalog(seeding, NOW);
    const seat = await seeding.seat.findFirstOrThrow({ orderBy: { id: "asc" } });
    eventId = seat.eventId;
    seatId = seat.id;
  });
});

beforeEach(async () => {
  logs = [];
  await setSeat("AVAILABLE");
});

afterEach(() => {
  for (const disconnect of disconnects.splice(0)) {
    disconnect.abort();
  }
});

function setSeat(status: "AVAILABLE" | "HELD") {
  return db().seat.update({ where: { id: seatId }, data: { status } });
}

function serverInstance(config: Partial<SeatMapStreamConfig> = {}) {
  return createSeatMapStream({
    db,
    catalogLimit: async () => ({ allowed: true }),
    logger,
    ...config,
  });
}

type Instance = ReturnType<typeof serverInstance>;

function connect(
  instance: Instance,
  query = `eventId=${eventId}`,
  headers: Readonly<Record<string, string>> = {},
  disconnect = new AbortController(),
): Promise<Response> {
  disconnects.push(disconnect);
  return instance(
    new Request(`https://ticketarena.example/api/seat-map/stream?${query}`, {
      headers,
      signal: disconnect.signal,
    }),
  );
}

const seatStatus = (message: SseMessage): string =>
  JSON.parse(message.data).seats.find(({ id }: { id: string }) => id === seatId).status;

function abortedController(): AbortController {
  const controller = new AbortController();
  controller.abort();
  return controller;
}

async function nextStatus(client: SseClient): Promise<string> {
  return seatStatus(await client.nextOf("seat-map"));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The stream asks for the client once per read, so this notes when each read starts. */
function observedReads() {
  const starts: number[] = [];
  return {
    starts,
    db: () => {
      starts.push(performance.now());
      return db();
    },
    /** Node may fire a timer up to a millisecond early. */
    expectApart(intervalMs: number) {
      for (const [index, start] of starts.slice(1).entries()) {
        expect(start - (starts[index] ?? 0)).toBeGreaterThanOrEqual(intervalMs - 2);
      }
    },
  };
}

/** Runs `work` while every seat map read of that database waits in Postgres. */
async function whileReadsHang(
  work: (locking: TransactionClient) => Promise<void>,
  of = database,
): Promise<void> {
  await withClient(
    of,
    (locking) =>
      locking.$transaction(async (tx) => {
        await tx.$executeRaw`LOCK TABLE events, seats IN ACCESS EXCLUSIVE MODE`;
        await work(tx);
      }),
    { transaction: { maxWaitMs: 5_000, timeoutMs: 25_000 } },
  );
}

describe("a new connection", () => {
  test("first receives the full seat map as an uncached event stream", async () => {
    await setSeat("HELD");

    const response = await connect(serverInstance());

    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store, no-transform");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    const first = await new SseClient(response).next();
    expect(first).toMatchObject({ event: "seat-map", retry: 1000 });
    const map = JSON.parse(first?.data ?? "");
    expect(map.eventId).toBe(eventId);
    expect(map.seats).toHaveLength(await db().seat.count({ where: { eventId } }));
    expect(map.seats.find(({ id }: { id: string }) => id === seatId)).toEqual({
      id: seatId,
      section: expect.any(String),
      row: expect.any(String),
      number: expect.any(Number),
      status: "HELD",
      priceMinor: expect.any(Number),
      currency: "EUR",
    });
  });

  test.each([
    ["malformed", "eventId=nope"],
    ["missing", ""],
  ])(
    "with a %s event id is refused naming the field, without the database",
    async (_case, query) => {
      const instance = serverInstance({
        db: () => {
          throw new Error("the database is not used here");
        },
      });

      const response = await connect(instance, query);

      expect(response.status).toBe(400);
      expect(await response.text()).toContain("eventId");
      expect(logs).toEqual([]);
    },
  );

  test("of an unknown event is refused", async () => {
    const response = await connect(serverInstance(), `eventId=${randomUUID()}`);

    expect(response.status).toBe(404);
    expect(logs).toEqual([]);
  });
});

describe("a seat change", () => {
  test("reaches every open connection within 2 seconds, and so does freeing the seat", async () => {
    const instance = serverInstance();
    const clients = await Promise.all(
      [1, 2, 3].map(async () => new SseClient(await connect(instance))),
    );
    expect(await Promise.all(clients.map(nextStatus))).toEqual(Array(3).fill("AVAILABLE"));

    for (const status of ["HELD", "AVAILABLE"] as const) {
      await setSeat(status);
      const changed = performance.now();
      expect(await Promise.all(clients.map(nextStatus))).toEqual(Array(3).fill(status));
      expect(performance.now() - changed).toBeLessThan(2_000);
    }
  });

  test("is the only reason for a seat map: otherwise only keep-alives are sent", async () => {
    const reads = observedReads();
    const instance = serverInstance({
      db: reads.db,
      timings: { readIntervalMs: 20, keepAliveMs: 50, lifetimeMs: 700 },
    });

    const [first, ...others] = await new SseClient(await connect(instance)).rest();

    expect(first?.event).toBe("seat-map");
    expect(reads.starts.length).toBeGreaterThan(3);
    expect(others.length).toBeGreaterThan(2);
    // An EventSource drops a message without data, so a keep-alive must carry some.
    expect(new Set(others.map(({ event, data }) => `${event} ${data}`))).toEqual(
      new Set(["keep-alive {}"]),
    );
  });

  test("reaches a slow client as the latest map only", async () => {
    const reads = observedReads();
    const instance = serverInstance({ db: reads.db, timings: { readIntervalMs: 20 } });
    const client = new SseClient(await connect(instance));
    for (const status of ["HELD", "AVAILABLE", "HELD", "AVAILABLE", "HELD"] as const) {
      await setSeat(status);
      const seen = reads.starts.length;
      await vi.waitUntil(() => reads.starts.length > seen + 1, { timeout: 10_000 });
    }

    expect(await nextStatus(client)).toBe("AVAILABLE");
    expect(await nextStatus(client)).toBe("HELD");
    await setSeat("AVAILABLE");
    expect(await nextStatus(client)).toBe("AVAILABLE");
  });
});

describe("the viewers of one event", () => {
  test("share one read per interval, and the reads stop after the last one leaves", async () => {
    const reads = observedReads();
    const instance = serverInstance({ db: reads.db, timings: { readIntervalMs: 200 } });
    const clients = await Promise.all(
      Array.from({ length: 30 }, async () => new SseClient(await connect(instance))),
    );
    await Promise.all(clients.map(nextStatus));
    await vi.waitUntil(() => reads.starts.length >= 4, { timeout: 10_000 });
    reads.expectApart(200);

    const [last, ...others] = clients;
    await Promise.all(others.map((client) => client.close()));
    const shared = reads.starts.length;
    await vi.waitUntil(() => reads.starts.length > shared, { timeout: 10_000 });
    await last?.close();
    const final = reads.starts.length;
    await sleep(600);

    expect(reads.starts).toHaveLength(final);
  });

  test("production reads once per second", async () => {
    const reads = observedReads();
    const instance = serverInstance({ db: reads.db });
    await Promise.all([connect(instance), connect(instance)]);
    await vi.waitUntil(() => reads.starts.length >= 3, { timeout: 10_000 });

    reads.expectApart(1000);
  });

  test("cannot cause more reads by leaving and rejoining, and never get an earlier map", async () => {
    const reads = observedReads();
    const instance = serverInstance({ db: reads.db, timings: { readIntervalMs: 150 } });

    for (const status of ["HELD", "AVAILABLE", "HELD", "AVAILABLE"] as const) {
      await setSeat(status);
      const client = new SseClient(await connect(instance));
      expect(await nextStatus(client)).toBe(status);
      await client.close();
    }

    expect(reads.starts).toHaveLength(4);
    reads.expectApart(150);
  });

  test("never cause overlapping reads, also when they leave and rejoin during a slow one", async () => {
    const reads = observedReads();
    const instance = serverInstance({ db: reads.db, timings: { readIntervalMs: 30 } });
    const waiting: Promise<Response>[] = [];

    await whileReadsHang(async () => {
      for (let visit = 0; visit < 5; visit += 1) {
        const disconnect = new AbortController();
        waiting.push(connect(instance, undefined, undefined, disconnect));
        await sleep(60);
        disconnect.abort();
      }
      waiting.push(connect(instance));
      await sleep(60);
      expect(reads.starts).toHaveLength(1);
    });

    const last = (await Promise.all(waiting)).at(-1);
    expect(last?.status).toBe(200);
  });

  test("leave no reader behind when they disconnect before or during the first read", async () => {
    const reads = observedReads();
    const instance = serverInstance({ db: reads.db, timings: { readIntervalMs: 30 } });
    await connect(instance, undefined, undefined, abortedController());
    await sleep(100);
    expect(reads.starts).toHaveLength(0);

    await whileReadsHang(async () => {
      const disconnect = new AbortController();
      const pending = connect(instance, undefined, undefined, disconnect);
      await vi.waitUntil(() => reads.starts.length === 1, { timeout: 10_000 });
      disconnect.abort();
      await pending;
    });
    await sleep(200);

    expect(reads.starts).toHaveLength(1);
  });

  test("leave through the request's abort signal too", async () => {
    const reads = observedReads();
    const instance = serverInstance({ db: reads.db, timings: { readIntervalMs: 30 } });
    const disconnect = new AbortController();
    const client = new SseClient(await connect(instance, undefined, undefined, disconnect));

    disconnect.abort();
    const final = reads.starts.length;
    await sleep(200);

    expect(reads.starts).toHaveLength(final);
    expect((await client.rest()).map(({ event }) => event)).toEqual(["seat-map"]);
  });
});

describe("the server ends a connection", () => {
  test("after its lifetime, and stops reading", async () => {
    const reads = observedReads();
    const instance = serverInstance({
      db: reads.db,
      timings: { readIntervalMs: 30, lifetimeMs: 300 },
    });
    const opened = performance.now();

    await new SseClient(await connect(instance)).rest();

    expect(performance.now() - opened).toBeGreaterThanOrEqual(290);
    const final = reads.starts.length;
    await sleep(200);
    expect(reads.starts).toHaveLength(final);
    expect(logs).toEqual([]);
  });

  test("when a read fails, then refuses new ones without details until reads work again", async () => {
    let failing = false;
    const reads = observedReads();
    // A real database without the tables: the read fails in Postgres.
    await withClient(empty, async (broken) => {
      const instance = serverInstance({
        db: () => {
          const client = reads.db();
          return failing ? broken : client;
        },
        timings: { readIntervalMs: 50 },
      });
      const clients = await Promise.all(
        [1, 2].map(async () => new SseClient(await connect(instance))),
      );

      failing = true;
      await Promise.all(clients.map((client) => client.rest()));
      expect(logs).toHaveLength(1);
      const final = reads.starts.length;
      await sleep(300);
      expect(reads.starts).toHaveLength(final);

      const refused = await connect(instance);
      expect(refused.status).toBe(500);
      expect(await refused.json()).toEqual({ error: "Internal server error" });

      failing = false;
      expect(await nextStatus(new SseClient(await connect(instance)))).toBe("AVAILABLE");
    });
  });

  test("when a read hangs, and starts no second one while it may still end", async () => {
    const reads = observedReads();
    const instance = serverInstance({
      db: reads.db,
      timings: { readIntervalMs: 30, readTimeoutMs: 300 },
    });
    const client = new SseClient(await connect(instance));

    await whileReadsHang(async () => {
      await client.rest();
      const hanging = reads.starts.length;
      expect((await connect(instance)).status).toBe(500);
      expect(reads.starts).toHaveLength(hanging);
    });

    await vi.waitUntil(async () => (await connect(instance)).status === 200, { timeout: 10_000 });
  });
});

describe("a read that never settles", () => {
  test.each(["answers", "fails"] as const)(
    "blocks its event only for a limited time, and has no effect when it %s late",
    async (settlement) => {
      const reads = observedReads();
      await withClient(lost, async (hanging) => {
        let hangs = true;
        const instance = serverInstance({
          db: () => {
            const client = reads.db();
            return hangs ? hanging : client;
          },
          timings: { readIntervalMs: 30, readTimeoutMs: 500, readAbandonMs: 2_000 },
        });
        let client: SseClient | undefined;

        await whileReadsHang(async (locking) => {
          expect((await connect(instance)).status).toBe(500);
          hangs = false;
          expect((await connect(instance)).status).toBe(500);
          expect(reads.starts).toHaveLength(1);

          await sleep(2_000);
          client = new SseClient(await connect(instance));
          expect(await nextStatus(client)).toBe("AVAILABLE");
          if (settlement === "fails") {
            await locking.$queryRaw`
              SELECT pg_cancel_backend(pid) FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          }
        }, lost);
        await sleep(300);

        await setSeat("HELD");
        expect(client && (await nextStatus(client))).toBe("HELD");
        expect(logs).toHaveLength(1);
      });
    },
  );
});

describe("when every connection a process may hold is open", () => {
  const closings: Record<string, (client: SseClient, disconnect: AbortController) => unknown> = {
    "the browser leaves": (client) => client.close(),
    "the request is aborted": (_client, disconnect) => disconnect.abort(),
    "the lifetime ends": (client) => client.rest(),
  };

  test.each(Object.entries(closings))(
    "a new one is refused before the database, until %s",
    async (_case, closeFirst) => {
      const instance = serverInstance({
        maxConnections: 1,
        timings: { readIntervalMs: 30, lifetimeMs: 1_000 },
      });
      const disconnect = new AbortController();
      const client = new SseClient(await connect(instance, undefined, undefined, disconnect));

      // A read would find this event unknown and answer 404.
      const refused = await connect(instance, `eventId=${randomUUID()}`);
      expect(refused.status).toBe(503);

      await closeFirst(client, disconnect);
      expect((await connect(instance)).status).toBe(200);
      expect(logs).toEqual([]);
    },
  );

  test("a connection refused after its first read does not keep its place", async () => {
    const instance = serverInstance({ maxConnections: 1 });

    expect((await connect(instance, `eventId=${randomUUID()}`)).status).toBe(404);
    expect((await connect(instance)).status).toBe(200);
  });

  test("production holds 500", async () => {
    const instance = serverInstance();
    const opened = await Promise.all(Array.from({ length: 500 }, () => connect(instance)));

    expect(new Set(opened.map(({ status }) => status))).toEqual(new Set([200]));
    expect((await connect(instance)).status).toBe(503);
  });
});

describe("connecting", () => {
  test("counts as a catalog query: above the limit it is refused before the database", async () => {
    const address = { "x-vercel-forwarded-for": "203.0.113.7" };
    const env = {
      VERCEL: "1",
      UPSTASH_REDIS_REST_URL: upstash.url,
      UPSTASH_REDIS_REST_TOKEN: upstash.token,
    };
    const catalogLimit = createCatalogLimit(
      { readEnv: () => env, logger },
      { prefix: `${upstash.prefix}${randomUUID()}:`, limit: 2, timeoutMs: 10_000 },
    );
    const reads = observedReads();
    const instance = serverInstance({ db: reads.db, catalogLimit });
    await catalogLimit(new Headers(address));
    const allowed = new SseClient(await connect(instance, undefined, address));
    await allowed.close();
    const used = reads.starts.length;

    const refused = await connect(instance, undefined, address);

    expect(refused.status).toBe(429);
    const retryAfter = Number(refused.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(reads.starts).toHaveLength(used);
    expect(logs).toEqual([]);
  });
});
