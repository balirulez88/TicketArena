import { randomUUID } from "node:crypto";
import { NOW, withClient } from "@ticketarena/booking/testing";
import type { Logger } from "@ticketarena/contracts";
import { seedCatalog } from "@ticketarena/db/seed";
import { setupTestDatabase, setupTestUpstash } from "@ticketarena/test-infra";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import superjson from "superjson";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { type CatalogLimitOptions, createCatalogLimit } from "../catalog-rate-limit";
import { logProcedureError } from "../logger";
import { refusedUrl, startFakeUpstash } from "../testing/fake-upstash";
import { rejectionOf, WIRE_URL, wireFetch } from "../testing/wire-client";
import {
  type ContextServices,
  createContextServices,
  createTRPCContextFactory,
  lazyBooking,
} from "../trpc";
import { type AppRouter, appRouter } from "./_app";

const database = setupTestDatabase();
const upstash = setupTestUpstash();
const booking = lazyBooking(() => ({ DATABASE_URL: database.url, DATABASE_DRIVER: "pg" }));

const ALICE_IP = "203.0.113.7";

let eventId = "";
let prefix = "";
let logs: string[] = [];

const logger: Logger = {
  info: (fields, message) => logs.push(JSON.stringify({ fields, message })),
  warn: (fields, message) => logs.push(JSON.stringify({ fields, message })),
  error: (fields, message) => logs.push(JSON.stringify({ fields, message })),
  child: () => logger,
};

beforeAll(async () => {
  vi.stubEnv("SESSION_SECRET", "s".repeat(32));
  await withClient(database, (seeding) => seedCatalog(seeding, NOW));
  eventId = (await booking.db().event.findFirstOrThrow()).id;
});

afterAll(async () => {
  await booking.db().$disconnect();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  prefix = `${upstash.prefix}${randomUUID()}:`;
  logs = [];
});

type Env = Readonly<Record<string, string | undefined>>;

const onVercel = (): Env => ({
  VERCEL: "1",
  UPSTASH_REDIS_REST_URL: upstash.url,
  UPSTASH_REDIS_REST_TOKEN: upstash.token,
});

type SentHeaders = Readonly<Record<string, string>>;

/** Browsers whose requests reach the instance with `address` in the platform's header. */
const from = (address: string): SentHeaders => ({ "x-vercel-forwarded-for": address });

const ALICE = from(ALICE_IP);
const BOB = from("2001:db8::7");

function clients(services: ContextServices, runtime = booking) {
  const createContext = createTRPCContextFactory(runtime, services);
  return (headers: SentHeaders) =>
    createTRPCClient<AppRouter>({
      links: [
        httpBatchLink({
          url: WIRE_URL,
          transformer: superjson,
          headers,
          fetch: wireFetch(appRouter, createContext, logProcedureError(logger)),
        }),
      ],
    });
}

interface Instance extends CatalogLimitOptions {
  readonly env?: Env;
  readonly runtime?: typeof booking;
}

/**
 * One server instance with its own services. The store gets more time than in production, so that
 * a loaded test machine never lets a query pass uncounted.
 */
function serverInstance({ env = onVercel(), runtime = booking, ...options }: Instance = {}) {
  const config = { readEnv: () => env, logger };
  const services = {
    ...createContextServices(config),
    catalogLimit: createCatalogLimit(config, { prefix, timeoutMs: 10_000, ...options }),
  };
  return clients(services, runtime);
}

async function countedKeys(): Promise<string[]> {
  const keys = await upstash.command(["KEYS", `${prefix}*`]);
  return Array.isArray(keys) ? keys.map(String) : [];
}

describe("the catalog limit", () => {
  test("events.list, events.get and seats.map share one limit per address across instances", async () => {
    const first = serverInstance({ limit: 3 });
    const second = serverInstance({ limit: 3 });
    await first(ALICE).events.list.query();
    await second(ALICE).events.get.query({ eventId });
    await first(ALICE).seats.map.query({ eventId });

    for (const refused of [
      () => second(ALICE).events.list.query(),
      () => first(ALICE).events.get.query({ eventId }),
      () => second(ALICE).seats.map.query({ eventId }),
    ]) {
      expect((await rejectionOf<AppRouter>(refused())).data?.code).toBe("TOO_MANY_REQUESTS");
    }
    expect((await first(BOB).seats.map.query({ eventId })).eventId).toBe(eventId);
  });

  test("an IPv6 address is counted too", async () => {
    const client = serverInstance({ limit: 1 });
    await client(BOB).events.list.query();

    const refusal = await rejectionOf<AppRouter>(client(BOB).events.list.query());

    expect(refusal.data?.code).toBe("TOO_MANY_REQUESTS");
  });

  test("a refusal says how long to wait, and after that time queries pass again", async () => {
    const client = serverInstance({ limit: 1, windowMs: 2_000 });
    await client(ALICE).events.list.query();

    const refusal = await rejectionOf<AppRouter>(client(ALICE).events.list.query());
    const retryAfterMs = refusal.data?.retryAfterMs ?? 0;
    expect(retryAfterMs).toBeGreaterThan(0);
    expect(retryAfterMs).toBeLessThanOrEqual(2_000);

    await new Promise((resolve) => setTimeout(resolve, retryAfterMs + 50));
    expect((await client(ALICE).events.list.query()).items).not.toHaveLength(0);
  });

  test("production allows 600 queries per 60 s", async () => {
    const client = serverInstance();
    await client(ALICE).events.list.query();
    const [key, ...others] = await countedKeys();
    expect(others).toEqual([]);
    await upstash.command(["INCRBY", key ?? "", 598]);

    await client(ALICE).events.list.query();
    const refusal = await rejectionOf<AppRouter>(client(ALICE).events.list.query());

    expect(refusal.data?.code).toBe("TOO_MANY_REQUESTS");
    expect(refusal.data?.retryAfterMs).toBeGreaterThan(30_000);
    expect(refusal.data?.retryAfterMs).toBeLessThanOrEqual(60_000);
  });

  test("a batched request counts once per query in it", async () => {
    const client = serverInstance({ limit: 2 })(ALICE);

    const outcomes = await Promise.allSettled([
      client.events.list.query(),
      client.events.get.query({ eventId }),
      client.seats.map.query({ eventId }),
    ]);

    expect(outcomes.map(({ status }) => status).sort()).toEqual([
      "fulfilled",
      "fulfilled",
      "rejected",
    ]);
  });

  test("refused queries write no log lines, other failures still do", async () => {
    const refused = serverInstance({ limit: 0 })(ALICE);
    const refusals = await Promise.all([
      rejectionOf<AppRouter>(refused.events.list.query()),
      rejectionOf<AppRouter>(refused.seats.map.query({ eventId })),
    ]);
    expect(refusals.map(({ data }) => data?.code)).toEqual([
      "TOO_MANY_REQUESTS",
      "TOO_MANY_REQUESTS",
    ]);
    expect(logs).toEqual([]);

    await rejectionOf<AppRouter>(
      serverInstance()(ALICE).events.get.query({ eventId: randomUUID() }),
    );
    expect(logs).toHaveLength(1);
  });

  test("a refused query never uses the database", async () => {
    let uses = 0;
    const runtime = {
      ...booking,
      db: () => {
        uses += 1;
        return booking.db();
      },
    };

    // Also with an auth cookie of the right shape that no session has: resolving it would be a
    // database lookup an already refused client could force on every request.
    const forged = { ...ALICE, cookie: `ta_auth=${"A".repeat(43)}` };
    const client = serverInstance({ limit: 0, runtime });
    for (const headers of [ALICE, forged]) {
      await rejectionOf<AppRouter>(client(headers).seats.map.query({ eventId }));
      await rejectionOf<AppRouter>(client(headers).events.list.query());
      await rejectionOf<AppRouter>(client(headers).events.get.query({ eventId }));
    }

    expect(uses).toBe(0);
  });
});

describe("without a trusted address the query passes uncounted", () => {
  test.each([
    ["a forged header outside Vercel", { VERCEL: undefined }, ALICE],
    ["a forged header with VERCEL other than 1", { VERCEL: "0" }, ALICE],
    ["no header on Vercel", {}, {}],
    ["only headers a client can write", {}, { "x-forwarded-for": ALICE_IP, "x-real-ip": ALICE_IP }],
    ["a value that is not an address", {}, from("alice")],
    ["a list of addresses", {}, from(`${ALICE_IP}, 198.51.100.1`)],
  ])("%s", async (_case, env, headers: SentHeaders) => {
    const client = serverInstance({ limit: 0, env: { ...onVercel(), ...env } });

    expect((await client(headers).events.list.query()).items).not.toHaveLength(0);
    expect(await countedKeys()).toEqual([]);
  });
});

describe("when the store fails the query passes and the failure is logged without the address", () => {
  // Far below the 30 s test timeout a hang would hit, yet generous to a loaded machine.
  const BOUND_MS = 10_000;

  /** The services exactly as production builds them. */
  function production(env: Env) {
    return clients(createContextServices({ readEnv: () => env, logger }));
  }

  async function expectPass(env: Env) {
    const started = performance.now();
    expect((await production(env)(ALICE).events.list.query()).items).not.toHaveLength(0);
    expect(performance.now() - started).toBeLessThan(BOUND_MS);
    expect(logs).toHaveLength(1);
    expect(logs.join()).not.toContain(ALICE_IP);
  }

  test("stopped", async () => {
    await expectPass({ ...onVercel(), UPSTASH_REDIS_REST_URL: await refusedUrl() });
  });

  test.each(["silent", "error"] as const)("answering: %s", async (mode) => {
    const fake = await startFakeUpstash(mode);
    // The deadline itself, not the elapsed time, which also holds the database query.
    const deadlines = vi.spyOn(AbortSignal, "timeout");
    try {
      await expectPass({ ...onVercel(), UPSTASH_REDIS_REST_URL: fake.url });
      expect(fake.commands).toHaveLength(1);
      expect(deadlines.mock.calls).toEqual([[1000]]);
    } finally {
      deadlines.mockRestore();
      await fake.close();
    }
  });

  test("misconfigured, logged once", async () => {
    const client = production({ VERCEL: "1" });
    await client(ALICE).events.list.query();
    await client(ALICE).events.list.query();

    expect(logs).toHaveLength(1);
    expect(logs.join()).toContain("UPSTASH_REDIS_REST_URL");
  });
});
