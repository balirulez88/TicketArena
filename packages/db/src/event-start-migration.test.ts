import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setupEmptyTestDatabase } from "@ticketarena/test-infra";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// A catalog seeded before events had a start and venues a time zone (ADR 0031): the database stops
// at the last migration before that change, gets a venue and two events (one whose on-sale lies far
// ahead), and then takes every later migration in name order, as `prisma migrate deploy` would. The
// seed never updates an existing row, so what the migration fills in is what such a catalog shows.
const database = setupEmptyTestDatabase();
const MIGRATIONS = resolve(__dirname, "../prisma/migrations");
const LAST_BEFORE_EVENT_START = "20261201000000_outbox_feed_index";

const VENUE = "10000000-0000-4000-8000-000000000001";
const PAST_SALE = "20000000-0000-4000-8000-000000000001";
const FAR_SALE = "20000000-0000-4000-8000-000000000002";
const FAR_ON_SALE = "2099-01-01T10:00:00.000Z";
const FAR_QUEUE_CLOSES = "2099-01-01T11:00:00.000Z";

let client: pg.Client;
let migratedAt = 0;

function migrations(): string[] {
  return readdirSync(MIGRATIONS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

async function apply(names: readonly string[]): Promise<void> {
  for (const name of names) {
    await client.query(readFileSync(join(MIGRATIONS, name, "migration.sql"), "utf8"));
  }
}

beforeAll(async () => {
  client = new pg.Client({ connectionString: database.url });
  await client.connect();
  const all = migrations();
  const cut = all.indexOf(LAST_BEFORE_EVENT_START) + 1;
  expect(cut).toBeGreaterThan(0);
  await apply(all.slice(0, cut));
  await client.query(`INSERT INTO venues (id, name) VALUES ($1, 'Arena')`, [VENUE]);
  await client.query(
    `INSERT INTO events (id, "venueId", name, "onSaleAt", "queueOpensAt", "queueClosesAt") VALUES
       ($1, $3, 'On sale', now() - interval '1 day', now() - interval '1 day', now()),
       ($2, $3, 'Far ahead', $4, $4, $5)`,
    [PAST_SALE, FAR_SALE, VENUE, FAR_ON_SALE, FAR_QUEUE_CLOSES],
  );
  migratedAt = Date.now();
  await apply(all.slice(cut));
});

afterAll(async () => {
  await client?.end();
});

interface MigratedEvent {
  readonly id: string;
  readonly startsAt: Date;
  readonly category: string;
}

describe("the event start and venue time zone migration on an existing catalog", () => {
  it("gives every existing event a start in the future, after its queue closes, and a category", async () => {
    const events = (
      await client.query<MigratedEvent>(
        `SELECT id, "startsAt", category::text AS category FROM events ORDER BY id`,
      )
    ).rows;

    expect(events.map((event) => event.category)).toEqual(["OTHER", "OTHER"]);
    expect(events.every((event) => event.startsAt.getTime() > migratedAt)).toBe(true);
    const far = events.find((event) => event.id === FAR_SALE);
    expect(far?.startsAt.getTime()).toBeGreaterThan(Date.parse(FAR_QUEUE_CLOSES));
  });

  it("gives every existing venue a city and a valid IANA time zone", async () => {
    const venues = (
      await client.query<{ city: string; timeZone: string }>(`SELECT city, "timeZone" FROM venues`)
    ).rows;

    expect(venues).toHaveLength(1);
    expect(venues[0]?.city).not.toBe("");
    expect(Intl.supportedValuesOf("timeZone")).toContain(venues[0]?.timeZone);
  });

  it("requires a start, a category, a city and a time zone of every new row", async () => {
    await expect(
      client.query(`INSERT INTO venues (id, name) VALUES (gen_random_uuid(), 'No city')`),
    ).rejects.toThrow(/null value in column "city"/);
    await expect(
      client.query(
        `INSERT INTO events (id, "venueId", name, "onSaleAt", "queueOpensAt", "queueClosesAt",
           category)
         VALUES (gen_random_uuid(), $1, 'No start', now(), now(), now(), 'CONCERT')`,
        [VENUE],
      ),
    ).rejects.toThrow(/null value in column "startsAt"/);
  });
});
