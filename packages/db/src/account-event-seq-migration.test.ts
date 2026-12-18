import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setupEmptyTestDatabase } from "@ticketarena/test-infra";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Before this migration a user's order against reset requests was its `createdAt` and
// `passwordChangedAt`. The database stops at the last migration before the account event sequence,
// gets users (inserted out of registration order, some with a changed password) and an issued
// reset token, and then takes every later migration in name order, as `prisma migrate deploy` would.
const database = setupEmptyTestDatabase();
const MIGRATIONS = resolve(__dirname, "../prisma/migrations");
const LAST_BEFORE_SEQUENCE = "20261218090000_identity_password_reset_request_outcomes";

const ids = {
  /** Registered second, changed its password last. */
  second: "10000000-0000-4000-8000-000000000001",
  /** Registered first, never changed its password. */
  first: "10000000-0000-4000-8000-000000000002",
  /** Registered third, changed its password first. */
  third: "10000000-0000-4000-8000-000000000003",
  token: "20000000-0000-4000-8000-000000000001",
};

let client: pg.Client;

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

async function user(id: string, createdAt: string, passwordChangedAt: string | null) {
  await client.query(
    `INSERT INTO identity.users (id, email, "passwordHash", "createdAt", "passwordChangedAt")
     VALUES ($1, $2, 'h', $3, $4)`,
    [id, `${id}@example.com`, createdAt, passwordChangedAt],
  );
}

beforeAll(async () => {
  client = new pg.Client({ connectionString: database.url });
  await client.connect();
  const all = migrations();
  const cut = all.indexOf(LAST_BEFORE_SEQUENCE) + 1;
  expect(cut).toBeGreaterThan(0);
  await apply(all.slice(0, cut));
  await user(ids.second, "2027-01-02T00:00:00.000Z", "2027-01-05T00:00:00.000Z");
  await user(ids.first, "2027-01-01T00:00:00.000Z", null);
  await user(ids.third, "2027-01-03T00:00:00.000Z", "2027-01-04T00:00:00.000Z");
  await client.query(
    `INSERT INTO identity.password_reset_tokens (id, "userId", "tokenHash", "createdAt", "expiresAt")
     VALUES ($1, $2, 'hash', '2027-01-06T00:00:00.000Z', '2027-01-06T00:30:00.000Z')`,
    [ids.token, ids.first],
  );
  await apply(all.slice(cut));
});

afterAll(async () => {
  await client.end();
});

async function seqs() {
  const { rows } = await client.query<{
    id: string;
    createdSeq: string;
    passwordChangedSeq: string | null;
  }>(`SELECT id, "createdSeq", "passwordChangedSeq" FROM identity.users`);
  const of = (id: string) => rows.find((row) => row.id === id);
  return { first: of(ids.first), second: of(ids.second), third: of(ids.third) };
}

describe("the account event sequence migration on a database with users", () => {
  it("numbers existing users in registration order, then their password changes after every registration", async () => {
    const { first, second, third } = await seqs();
    const n = (value: string | null | undefined) => Number(value);

    expect(n(first?.createdSeq)).toBeLessThan(n(second?.createdSeq));
    expect(n(second?.createdSeq)).toBeLessThan(n(third?.createdSeq));
    expect(first?.passwordChangedSeq).toBeNull();
    expect(n(third?.passwordChangedSeq)).toBeGreaterThan(n(third?.createdSeq));
    expect(n(second?.passwordChangedSeq)).toBeGreaterThan(n(third?.passwordChangedSeq));
  });

  it("stamps a registration after it from the shared sequence, above every backfilled number", async () => {
    const { second } = await seqs();
    const id = "10000000-0000-4000-8000-000000000004";
    const { rows } = await client.query<{ createdSeq: string }>(
      `INSERT INTO identity.users (id, email, "passwordHash", "createdAt")
       VALUES ($1, $2, 'h', now()) RETURNING "createdSeq"`,
      [id, `${id}@example.com`],
    );

    expect(Number(rows[0]?.createdSeq)).toBeGreaterThan(Number(second?.passwordChangedSeq));
  });

  it("defaults createdSeq to the shared identity.account_event_seq and requires it", async () => {
    const { rows } = await client.query<{ expr: string; notnull: boolean }>(
      `SELECT pg_get_expr(d.adbin, d.adrelid) AS expr, a.attnotnull AS notnull
       FROM pg_attribute a
       JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = 'identity.users'::regclass AND a.attname = 'createdSeq'`,
    );

    expect(rows).toEqual([
      { expr: "nextval('identity.account_event_seq'::regclass)", notnull: true },
    ]);
  });

  it("records a link issued before it as its request's issued decision", async () => {
    const { rows } = await client.query(
      `SELECT "requestId", outcome FROM identity.password_reset_request_decisions`,
    );

    expect(rows).toEqual([{ requestId: ids.token, outcome: "issued" }]);
  });
});
