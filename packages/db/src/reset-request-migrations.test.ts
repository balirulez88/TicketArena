import { execFile } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setupEmptyTestDatabase } from "@ticketarena/test-infra";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The two reset request migrations of ticket 88: the account event sequence and the decision table
// (20261218190000), which preview databases may have applied, then the request snapshot on top of it
// (20261218200000), which replaces the sequence. Each database stops before one of them, gets the
// rows the migration must cope with, and then takes the later migrations through the real
// `prisma migrate deploy`, which sends a migration to Postgres statement by statement: only the
// migration's own explicit transaction makes it atomic and keeps `identity.users` locked throughout.
const run = promisify(execFile);
const require = createRequire(import.meta.url);
const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const prismaCli = require.resolve("prisma/build/index.js");
const MIGRATIONS = join(packageDir, "prisma/migrations");
const LAST_BEFORE_SEQUENCE = "20261218090000_identity_password_reset_request_outcomes";
const SEQUENCE_MIGRATION = "20261218190000_identity_account_event_seq_and_reset_decisions";
const SNAPSHOT_MIGRATION = "20261218200000_identity_reset_request_snapshot";
const DEPLOY_TIMEOUT_MS = 120_000;

const seeded = setupEmptyTestDatabase();
const failing = setupEmptyTestDatabase();
const concurrent = setupEmptyTestDatabase();
const failingSnapshot = setupEmptyTestDatabase();
const snapshotSeeded = setupEmptyTestDatabase();

const ids = {
  /** Registered second, changed its password last. */
  second: "10000000-0000-4000-8000-000000000001",
  /** Registered first, never changed its password. */
  first: "10000000-0000-4000-8000-000000000002",
  /** Registered third, changed its password first. */
  third: "10000000-0000-4000-8000-000000000003",
  /** A link issued by the previous version, with no outcome row. */
  token: "20000000-0000-4000-8000-000000000001",
  /** A link issued by the previous version whose request also got a link-less outcome row. */
  tokenWithOutcome: "20000000-0000-4000-8000-000000000002",
  /** A request decided without a link by the previous version. */
  linkless: "20000000-0000-4000-8000-000000000003",
};

const workDirs: string[] = [];

afterAll(() => {
  for (const dir of workDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function migrations(): string[] {
  return readdirSync(MIGRATIONS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function through(last: string): string[] {
  const all = migrations();
  const cut = all.indexOf(last) + 1;
  expect(cut).toBeGreaterThan(0);
  return all.slice(0, cut);
}

/**
 * A migrations directory holding exactly these committed migrations (`edit` may rewrite one's SQL),
 * with a Prisma config pointing at it and at the committed schema.
 */
function migrationsDir(
  names: readonly string[],
  edit: (name: string, sql: string) => string = (_name, sql) => sql,
): string {
  const dir = mkdtempSync(join(tmpdir(), "ta-migrate-"));
  workDirs.push(dir);
  const target = join(dir, "migrations");
  for (const name of names) {
    cpSync(join(MIGRATIONS, name), join(target, name), { recursive: true });
    const file = join(target, name, "migration.sql");
    writeFileSync(file, edit(name, readFileSync(join(MIGRATIONS, name, "migration.sql"), "utf8")));
  }
  copyFileSync(join(MIGRATIONS, "migration_lock.toml"), join(target, "migration_lock.toml"));
  const slash = (path: string) => path.replaceAll("\\", "/");
  writeFileSync(
    join(dir, "prisma.config.ts"),
    `export default {
  schema: ${JSON.stringify(slash(join(packageDir, "prisma/schema.prisma")))},
  migrations: { path: ${JSON.stringify(slash(target))} },
  datasource: { url: process.env["DATABASE_URL"] },
};
`,
  );
  return dir;
}

/** `prisma migrate deploy` of the directory against the database, as production runs it. */
async function deploy(dir: string, databaseUrl: string): Promise<void> {
  await run(
    process.execPath,
    [prismaCli, "migrate", "deploy", "--config", join(dir, "prisma.config.ts")],
    { cwd: packageDir, env: { ...process.env, DATABASE_URL: databaseUrl } },
  );
}

async function connected(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

async function user(
  client: pg.Client,
  id: string,
  createdAt: string,
  passwordChangedAt: string | null,
) {
  await client.query(
    `INSERT INTO identity.users (id, email, "passwordHash", "createdAt", "passwordChangedAt")
     VALUES ($1, $2, 'h', $3, $4)`,
    [id, `${id}@example.com`, createdAt, passwordChangedAt],
  );
}

async function token(client: pg.Client, id: string, userId: string) {
  await client.query(
    `INSERT INTO identity.password_reset_tokens (id, "userId", "tokenHash", "createdAt", "expiresAt")
     VALUES ($1, $2, $3, '2027-01-06T00:00:00.000Z', '2027-01-06T00:30:00.000Z')`,
    [id, userId, `hash-${id}`],
  );
}

async function outcome(client: pg.Client, requestId: string, kind: string) {
  await client.query(
    `INSERT INTO identity.password_reset_request_outcomes ("requestId", outcome, "decidedAt")
     VALUES ($1, $2, '2027-01-06T00:00:00.000Z')`,
    [requestId, kind],
  );
}

/**
 * The rows the sequence migration must cope with, written before it: three users (two of them
 * with a changed password), a link with no outcome row, a link whose request also got a link-less
 * outcome (as a preview database where an earlier version of the change ran: that version read it
 * as issued), and a request decided without a link.
 */
async function preSequenceRows(client: pg.Client): Promise<void> {
  await user(client, ids.second, "2027-01-02T00:00:00.000Z", "2027-01-05T00:00:00.000Z");
  await user(client, ids.first, "2027-01-01T00:00:00.000Z", null);
  await user(client, ids.third, "2027-01-03T00:00:00.000Z", "2027-01-04T00:00:00.000Z");
  await token(client, ids.token, ids.first);
  await token(client, ids.tokenWithOutcome, ids.first);
  await outcome(client, ids.tokenWithOutcome, "no_account");
  await outcome(client, ids.linkless, "expired");
}

/** Waits until a session of the database waits for a lock on the table. */
async function waitForTableLockWaiter(client: pg.Client, table: string): Promise<void> {
  for (let tries = 0; tries < 400; tries += 1) {
    const { rows } = await client.query<{ waiting: number }>(
      `SELECT count(*)::int AS waiting FROM pg_locks
       WHERE locktype = 'relation' AND NOT granted AND relation = to_regclass($1)
         AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      [table],
    );
    if ((rows[0]?.waiting ?? 0) > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`nothing waited for a lock on ${table}`);
}

describe("the account event sequence migration on a database with users", () => {
  let client: pg.Client;

  beforeAll(async () => {
    client = await connected(seeded.url);
    await deploy(migrationsDir(through(LAST_BEFORE_SEQUENCE)), seeded.url);
    await preSequenceRows(client);
    await deploy(migrationsDir(through(SEQUENCE_MIGRATION)), seeded.url);
  }, DEPLOY_TIMEOUT_MS);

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

  it("is recorded as applied by prisma migrate deploy", async () => {
    const { rows } = await client.query(
      `SELECT finished_at IS NOT NULL AS finished, rolled_back_at FROM _prisma_migrations
       WHERE migration_name = $1`,
      [SEQUENCE_MIGRATION],
    );

    expect(rows).toEqual([{ finished: true, rolled_back_at: null }]);
  });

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
    const id = "10000000-0000-4000-8000-000000000005";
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

  it("records a link issued before it as its request's issued decision, over a link-less outcome of the same request", async () => {
    const { rows } = await client.query(
      `SELECT "requestId", outcome FROM identity.password_reset_request_decisions
       ORDER BY "requestId"`,
    );

    expect(rows).toEqual([
      { requestId: ids.token, outcome: "issued" },
      { requestId: ids.tokenWithOutcome, outcome: "issued" },
      { requestId: ids.linkless, outcome: "expired" },
    ]);
  });
});

describe("the account event sequence migration failing part-way through prisma migrate deploy", () => {
  it(
    "leaves no part of it applied",
    async () => {
      const client = await connected(failing.url);
      try {
        await deploy(migrationsDir(through(LAST_BEFORE_SEQUENCE)), failing.url);
        await user(client, ids.first, "2027-01-01T00:00:00.000Z", null);
        const firstAlter = 'ALTER TABLE "identity"."users" ADD COLUMN "createdSeq" BIGINT;';
        const broken = migrationsDir(through(SEQUENCE_MIGRATION), (name, sql) => {
          if (name !== SEQUENCE_MIGRATION) {
            return sql;
          }
          expect(sql).toContain(firstAlter);
          return sql.replace(firstAlter, `${firstAlter}\nSELECT 1 / 0;`);
        });

        await expect(deploy(broken, failing.url)).rejects.toThrow(SEQUENCE_MIGRATION);

        const { rows: recorded } = await client.query(
          `SELECT finished_at FROM _prisma_migrations WHERE migration_name = $1`,
          [SEQUENCE_MIGRATION],
        );
        expect(recorded).toEqual([{ finished_at: null }]);

        const { rows: columns } = await client.query(
          `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'identity' AND table_name = 'users'
           AND column_name IN ('createdSeq', 'passwordChangedSeq', 'passwordChangedAt')`,
        );
        const { rows: relations } = await client.query(
          `SELECT to_regclass('identity.account_event_seq') AS sequence,
                to_regclass('identity.password_reset_request_outcomes') AS outcomes,
                to_regclass('identity.password_reset_request_decisions') AS decisions`,
        );
        expect(columns).toEqual([{ column_name: "passwordChangedAt" }]);
        expect(relations).toEqual([
          {
            sequence: null,
            outcomes: "identity.password_reset_request_outcomes",
            decisions: null,
          },
        ]);
      } finally {
        await client.end();
      }
    },
    DEPLOY_TIMEOUT_MS,
  );
});

describe("a registration arriving while prisma migrate deploy runs the account event sequence migration", () => {
  it(
    "waits for the whole migration, and its number and every later one stay above every backfilled number",
    async () => {
      const client = await connected(concurrent.url);
      const blocker = await connected(concurrent.url);
      const registrar = await connected(concurrent.url);
      try {
        await deploy(migrationsDir(through(LAST_BEFORE_SEQUENCE)), concurrent.url);
        await user(client, ids.first, "2027-01-01T00:00:00.000Z", null);
        await user(client, ids.second, "2027-01-02T00:00:00.000Z", "2027-01-05T00:00:00.000Z");
        // Holds the outcomes table, so the migration stops at its rename: after every statement on
        // `identity.users`, before it commits.
        await blocker.query("BEGIN");
        await blocker.query("SELECT 1 FROM identity.password_reset_request_outcomes");
        const deploying = deploy(migrationsDir(through(SEQUENCE_MIGRATION)), concurrent.url);
        const deployed = deploying.then(
          () => undefined,
          (error: unknown) => error,
        );
        await waitForTableLockWaiter(client, "identity.password_reset_request_outcomes");

        const id = "10000000-0000-4000-8000-000000000009";
        const registering = registrar.query<{ createdSeq: string }>(
          `INSERT INTO identity.users (id, email, "passwordHash", "createdAt")
         VALUES ($1, $2, 'h', now()) RETURNING "createdSeq"`,
          [id, `${id}@example.com`],
        );
        // Statement by statement, `identity.users` would be free again here; the migration's
        // transaction keeps it locked until the migration commits.
        await waitForTableLockWaiter(client, "identity.users");
        await blocker.query("COMMIT");

        expect(await deployed).toBeUndefined();
        const registered = Number((await registering).rows[0]?.createdSeq);
        const { rows } = await client.query<{ highest: string }>(
          `SELECT max(GREATEST("createdSeq", COALESCE("passwordChangedSeq", 0)))::text AS highest
         FROM identity.users WHERE id <> $1`,
          [id],
        );
        const { rows: next } = await client.query<{ seq: string }>(
          `SELECT nextval('identity.account_event_seq')::text AS seq`,
        );
        expect(registered).toBeGreaterThan(Number(rows[0]?.highest));
        expect(Number(next[0]?.seq)).toBeGreaterThan(registered);
      } finally {
        await Promise.all([client.end(), blocker.end(), registrar.end()]);
      }
    },
    DEPLOY_TIMEOUT_MS,
  );
});

describe("the request snapshot migration on a database where the account event sequence ran", () => {
  let client: pg.Client;
  const later = "10000000-0000-4000-8000-000000000004";
  const latest = "10000000-0000-4000-8000-000000000005";

  beforeAll(async () => {
    // Its own database, brought to where a preview database may stand: the sequence migration
    // applied over the rows it copes with, then two more registrations and a password change under
    // it, then the snapshot migration.
    client = await connected(snapshotSeeded.url);
    await deploy(migrationsDir(through(LAST_BEFORE_SEQUENCE)), snapshotSeeded.url);
    await preSequenceRows(client);
    await deploy(migrationsDir(through(SEQUENCE_MIGRATION)), snapshotSeeded.url);
    for (const id of [later, latest]) {
      await client.query(
        `INSERT INTO identity.users (id, email, "passwordHash", "createdAt")
         VALUES ($1, $2, 'h', now())`,
        [id, `${id}@example.com`],
      );
    }
    await client.query(
      `UPDATE identity.users SET "passwordChangedSeq" = nextval('identity.account_event_seq')
       WHERE id = $1`,
      [ids.first],
    );
    await deploy(migrationsDir(through(SNAPSHOT_MIGRATION)), snapshotSeeded.url);
  }, DEPLOY_TIMEOUT_MS);

  afterAll(async () => {
    await client.end();
  });

  it("is recorded as applied by prisma migrate deploy", async () => {
    const { rows } = await client.query(
      `SELECT finished_at IS NOT NULL AS finished, rolled_back_at FROM _prisma_migrations
       WHERE migration_name = $1`,
      [SNAPSHOT_MIGRATION],
    );

    expect(rows).toEqual([{ finished: true, rolled_back_at: null }]);
  });

  it("marks every existing registration, and every password already changed, visible in every request snapshot", async () => {
    const { rows } = await client.query<{
      id: string;
      createdXid: string;
      passwordChangedXid: string | null;
      visible: boolean;
    }>(
      `SELECT id, "createdXid"::text AS "createdXid", "passwordChangedXid"::text AS "passwordChangedXid",
              pg_visible_in_snapshot("createdXid", '3:3:'::pg_snapshot) AS visible
       FROM identity.users ORDER BY id`,
    );

    // A snapshot whose xmin is the lowest normal transaction id still sees all of them.
    expect(rows).toEqual([
      { id: ids.second, createdXid: "2", passwordChangedXid: "2", visible: true },
      { id: ids.first, createdXid: "2", passwordChangedXid: "2", visible: true },
      { id: ids.third, createdXid: "2", passwordChangedXid: "2", visible: true },
      { id: later, createdXid: "2", passwordChangedXid: null, visible: true },
      { id: latest, createdXid: "2", passwordChangedXid: null, visible: true },
    ]);
  });

  it("drops the sequence and its columns", async () => {
    const { rows: columns } = await client.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'identity' AND table_name = 'users' AND column_name LIKE '%Seq'`,
    );
    const { rows: relations } = await client.query(
      `SELECT to_regclass('identity.account_event_seq') AS sequence`,
    );

    expect(columns).toEqual([]);
    expect(relations).toEqual([{ sequence: null }]);
  });

  it("stamps an insert that names no createdXid, as the previous web app's, with its own transaction id", async () => {
    const id = "10000000-0000-4000-8000-000000000006";
    await client.query("BEGIN");
    try {
      const { rows } = await client.query<{ own: boolean }>(
        `INSERT INTO identity.users (id, email, "passwordHash", "createdAt")
         VALUES ($1, $2, 'h', now()) RETURNING "createdXid" = pg_current_xact_id() AS own`,
        [id, `${id}@example.com`],
      );
      expect(rows).toEqual([{ own: true }]);
    } finally {
      await client.query("COMMIT");
    }
    const { rows: defaults } = await client.query<{ expr: string; notnull: boolean }>(
      `SELECT pg_get_expr(d.adbin, d.adrelid) AS expr, a.attnotnull AS notnull
       FROM pg_attribute a
       JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = 'identity.users'::regclass AND a.attname = 'createdXid'`,
    );
    expect(defaults).toEqual([{ expr: "pg_current_xact_id()", notnull: true }]);
  });

  it("keeps the decisions the sequence migration recorded", async () => {
    const { rows } = await client.query(
      `SELECT "requestId", outcome FROM identity.password_reset_request_decisions
       ORDER BY "requestId"`,
    );

    expect(rows).toEqual([
      { requestId: ids.token, outcome: "issued" },
      { requestId: ids.tokenWithOutcome, outcome: "issued" },
      { requestId: ids.linkless, outcome: "expired" },
    ]);
  });
});

describe("the request snapshot migration failing part-way through prisma migrate deploy", () => {
  it(
    "leaves no part of it applied",
    async () => {
      const client = await connected(failingSnapshot.url);
      try {
        await deploy(migrationsDir(through(SEQUENCE_MIGRATION)), failingSnapshot.url);
        await client.query(
          `INSERT INTO identity.users (id, email, "passwordHash", "createdAt")
           VALUES ($1, $2, 'h', now())`,
          [ids.first, `${ids.first}@example.com`],
        );
        const firstAlter =
          'ALTER TABLE "identity"."users" ALTER COLUMN "createdXid" SET DEFAULT pg_current_xact_id();';
        const broken = migrationsDir(through(SNAPSHOT_MIGRATION), (name, sql) => {
          if (name !== SNAPSHOT_MIGRATION) {
            return sql;
          }
          expect(sql).toContain(firstAlter);
          return sql.replace(firstAlter, `${firstAlter}\nSELECT 1 / 0;`);
        });

        await expect(deploy(broken, failingSnapshot.url)).rejects.toThrow(SNAPSHOT_MIGRATION);

        const { rows: recorded } = await client.query(
          `SELECT finished_at FROM _prisma_migrations WHERE migration_name = $1`,
          [SNAPSHOT_MIGRATION],
        );
        expect(recorded).toEqual([{ finished_at: null }]);
        const { rows: columns } = await client.query(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema = 'identity' AND table_name = 'users'
             AND column_name IN ('createdSeq', 'passwordChangedSeq', 'createdXid', 'passwordChangedXid')
           ORDER BY column_name`,
        );
        const { rows: relations } = await client.query(
          `SELECT to_regclass('identity.account_event_seq')::text AS sequence`,
        );
        expect(columns).toEqual([
          { column_name: "createdSeq" },
          { column_name: "passwordChangedSeq" },
        ]);
        expect(relations).toEqual([{ sequence: "identity.account_event_seq" }]);
      } finally {
        await client.end();
      }
    },
    DEPLOY_TIMEOUT_MS,
  );
});
