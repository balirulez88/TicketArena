import { randomBytes } from "node:crypto";
import { NOW, withClient } from "@ticketarena/booking/testing";
import { seedCatalog } from "@ticketarena/db/seed";
import { setupTestDatabase, setupTestUpstash } from "@ticketarena/test-infra";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createCaller } from "@/server/routers/_app";
import { SseClient } from "@/server/testing/sse-client";
import { createTRPCContext } from "@/server/trpc";
import { GET } from "./route";

const database = setupTestDatabase();
const upstash = setupTestUpstash();

// Production counts under an unprefixed key, so this file uses an address no other run has.
const address = `2001:db8::${randomBytes(2).toString("hex")}:${randomBytes(2).toString("hex")}`;
const headers = { "x-vercel-forwarded-for": address };
const limitKey = `catalog:rate:${address}`;

let eventId = "";

const trpcContext = () =>
  createTRPCContext({
    req: new Request("https://ticketarena.example/api/trpc", { headers }),
    resHeaders: new Headers(),
  });

const connect = () =>
  GET(
    new Request(`https://ticketarena.example/api/seat-map/stream?eventId=${eventId}`, { headers }),
  );

/** How many connections every client of this process holds to the test database. */
function openConnections(): Promise<number> {
  return withClient(database, async (observer) => {
    const [row] = await observer.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()`;
    return row?.count ?? 0;
  });
}

beforeAll(async () => {
  vi.stubEnv("SESSION_SECRET", "s".repeat(32));
  vi.stubEnv("DATABASE_URL", database.url);
  vi.stubEnv("DATABASE_DRIVER", "pg");
  vi.stubEnv("VERCEL", "1");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", upstash.url);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", upstash.token);
  await withClient(database, async (seeding) => {
    await seedCatalog(seeding, NOW);
    eventId = (await seeding.event.findFirstOrThrow()).id;
  });
});

afterAll(async () => {
  await upstash.command(["DEL", limitKey]);
  await (await trpcContext()).db().$disconnect();
  vi.unstubAllEnvs();
});

test("the stream sends what seats.map returns, over the same database client and catalog limit", async () => {
  const client = new SseClient(await connect());
  const first = await client.nextOf("seat-map");
  await client.close();
  const connections = await openConnections();
  expect(connections).toBeGreaterThan(0);

  const map = await createCaller(await trpcContext()).seats.map({ eventId });

  expect(JSON.parse(first.data)).toEqual(map);
  expect(await openConnections()).toBe(connections);
  expect(await upstash.command(["GET", limitKey])).toBe("2");

  await upstash.command(["INCRBY", limitKey, 598]);
  expect((await connect()).status).toBe(429);
});
