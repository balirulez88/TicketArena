import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setupTestDatabase } from "@ticketarena/test-infra";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The logical-restore runbook of ADR 0033, run exactly as the docs link it, on a migrated database
// holding one request of each kind the runbook must tell apart.
const RUNBOOK = "packages/db/prisma/runbooks/logical-restore-reset-requests.sql";
const repoRoot = resolve(__dirname, "../../..");
const runbook = readFileSync(resolve(repoRoot, RUNBOOK), "utf8");
const DOCS = [
  "docs/adr/0033-identity-reset-intake-runs-in-the-worker.md",
  "docs/database/index.md",
];

/**
 * The command the docs prescribe. psql's default keeps reading after an error, so a failed
 * statement inside the file's BEGIN would end in a ROLLBACK and exit 0; ON_ERROR_STOP=1 makes it
 * stop and exit non-zero. No `-1`: the file has its own BEGIN/COMMIT.
 */
const PSQL_FLAGS = ["-X", "-v", "ON_ERROR_STOP=1"] as const;
const PSQL_COMMAND = `psql "$DATABASE_URL" ${PSQL_FLAGS.join(" ")} -f ${RUNBOOK}`;

/** The check the docs and the runbook header require before a restart: 0 and 0 once committed. */
const VERIFICATION_QUERY =
  `SELECT (SELECT count(*) FROM "identity"."users" WHERE "createdXid" <> '2'::xid8 OR "passwordChangedXid" <> '2'::xid8) AS unfrozen_accounts, ` +
  `(SELECT count(*) FROM "identity"."outbox_events" e WHERE e."eventType" = 'user.password_reset_request_received' ` +
  `AND NOT EXISTS (SELECT 1 FROM "identity"."password_reset_request_decisions" d WHERE d."requestId" = e."id") ` +
  `AND NOT EXISTS (SELECT 1 FROM "identity"."password_reset_tokens" t WHERE t."id" = e."id")) AS undecided_requests;`;

/**
 * Runs the runbook through the psql of the test Postgres container (docker-compose.yml pins the
 * project name), with the documented flags, the file on stdin. The password goes in the child's
 * environment, never in argv or the URL, so no failure message can print it.
 */
function psqlRunbook(url: string) {
  const inContainer = new URL(url);
  inContainer.hostname = "localhost";
  inContainer.port = "5432";
  const password = decodeURIComponent(inContainer.password);
  inContainer.password = "";
  return spawnSync(
    "docker",
    [
      "compose",
      "-f",
      resolve(repoRoot, "docker-compose.yml"),
      "exec",
      "-T",
      "-e",
      "PGPASSWORD",
      "postgres",
      "psql",
      inContainer.toString(),
      ...PSQL_FLAGS,
      "-f",
      "-",
    ],
    { input: runbook, encoding: "utf8", env: { ...process.env, PGPASSWORD: password } },
  );
}

const database = setupTestDatabase();

const ids = {
  changedUser: "30000000-0000-4000-8000-000000000001",
  untouchedUser: "30000000-0000-4000-8000-000000000002",
  /** A request decided `no_account` before the restore. */
  decided: "40000000-0000-4000-8000-000000000001",
  /** A request whose link was issued, its decision row already pruned. */
  issued: "40000000-0000-4000-8000-000000000002",
  /** A request recorded but not yet decided. */
  pending: "40000000-0000-4000-8000-000000000003",
};

let client: pg.Client;

async function intakeRow(id: string): Promise<void> {
  await client.query(
    `INSERT INTO identity.outbox_events (id, "aggregateType", "aggregateId", "eventType", payload)
     VALUES ($1, 'password_reset_request', $2, 'user.password_reset_request_received', '{}')`,
    [id, id],
  );
}

async function users() {
  const { rows } = await client.query<{
    id: string;
    createdXid: string;
    passwordChangedXid: string | null;
  }>(
    `SELECT id, "createdXid"::text AS "createdXid", "passwordChangedXid"::text AS "passwordChangedXid"
     FROM identity.users ORDER BY id`,
  );
  return rows;
}

async function decisions() {
  const { rows } = await client.query<{ requestId: string; outcome: string; decidedAt: Date }>(
    `SELECT "requestId", outcome, "decidedAt" FROM identity.password_reset_request_decisions
     ORDER BY "requestId"`,
  );
  return rows;
}

beforeAll(async () => {
  client = new pg.Client({ connectionString: database.url });
  await client.connect();
  await client.query(
    `INSERT INTO identity.users (id, email, "passwordHash", "createdAt", "passwordChangedXid")
     VALUES ($1, 'changed@example.com', 'h', now(), pg_current_xact_id()),
            ($2, 'untouched@example.com', 'h', now(), NULL)`,
    [ids.changedUser, ids.untouchedUser],
  );
  for (const id of [ids.decided, ids.issued, ids.pending]) {
    await intakeRow(id);
  }
  await client.query(
    `INSERT INTO identity.password_reset_request_decisions ("requestId", outcome, "decidedAt")
     VALUES ($1, 'no_account', '2027-01-06T00:00:00.000Z')`,
    [ids.decided],
  );
  await client.query(
    `INSERT INTO identity.password_reset_tokens (id, "userId", "tokenHash", "createdAt", "expiresAt")
     VALUES ($1, $2, 'hash-issued', '2027-01-06T00:00:00.000Z', '2027-01-06T00:30:00.000Z')`,
    [ids.issued, ids.changedUser],
  );
});

afterAll(async () => {
  await client.end();
});

describe("the logical-restore runbook for reset requests", () => {
  it("is the SQL the docs link, run with the command and checked with the query they give", () => {
    for (const doc of DOCS) {
      const text = readFileSync(resolve(repoRoot, doc), "utf8");
      expect(text).toContain("prisma/runbooks/logical-restore-reset-requests.sql");
      expect(text).toContain(PSQL_COMMAND);
      expect(text).toContain(VERIFICATION_QUERY);
      expect(text).toContain("the state the runbook commits, which is safe to restart on");
    }
    expect(runbook).toContain(PSQL_COMMAND);
    expect(runbook).toContain(`--   ${VERIFICATION_QUERY}`);
    expect(runbook).toContain(
      'LOCK TABLE "identity"."users", "identity"."outbox_events" IN EXCLUSIVE MODE;',
    );
  });

  it("freezes the account xids, keeps decisions and tokens, expires pending requests, and a second run changes nothing", async () => {
    await client.query(runbook);

    expect(await users()).toEqual([
      { id: ids.changedUser, createdXid: "2", passwordChangedXid: "2" },
      { id: ids.untouchedUser, createdXid: "2", passwordChangedXid: null },
    ]);
    const first = await decisions();
    expect(first).toEqual([
      {
        requestId: ids.decided,
        outcome: "no_account",
        decidedAt: new Date("2027-01-06T00:00:00.000Z"),
      },
      { requestId: ids.pending, outcome: "expired", decidedAt: expect.any(Date) },
    ]);
    const firstUsers = await users();

    await client.query(runbook);

    expect(await decisions()).toEqual(first);
    expect(await users()).toEqual(firstUsers);
    expect((await client.query(VERIFICATION_QUERY)).rows).toEqual([
      { unfrozen_accounts: "0", undecided_requests: "0" },
    ]);
  });
});

describe("the logical-restore runbook run with the documented psql command", () => {
  const failing = setupTestDatabase();
  const pending = "40000000-0000-4000-8000-000000000009";

  it("exits non-zero and changes nothing when a statement fails", async () => {
    const db = new pg.Client({ connectionString: failing.url });
    await db.connect();
    try {
      await db.query(
        `INSERT INTO identity.users (id, email, "passwordHash", "createdAt")
         VALUES ('30000000-0000-4000-8000-000000000009', 'fresh@example.com', 'h', now())`,
      );
      await db.query(
        `INSERT INTO identity.outbox_events (id, "aggregateType", "aggregateId", "eventType", payload)
         VALUES ($1, 'password_reset_request', $2, 'user.password_reset_request_received', '{}')`,
        [pending, pending],
      );
      // The decisions INSERT, after the lock and the xid rewrite, now fails.
      await db.query(
        "ALTER TABLE identity.password_reset_request_decisions RENAME TO decisions_moved",
      );

      const run = psqlRunbook(failing.url);

      await db.query(
        "ALTER TABLE identity.decisions_moved RENAME TO password_reset_request_decisions",
      );
      expect(run.error).toBeUndefined();
      // 3 is psql's own exit code for a script stopped by ON_ERROR_STOP, not docker's or a
      // connection failure's (1 or 2), and the error names the statement that stopped it.
      expect(run.status).toBe(3);
      expect(run.stderr).toContain(
        'relation "identity.password_reset_request_decisions" does not exist',
      );
      expect((await db.query(VERIFICATION_QUERY)).rows).toEqual([
        { unfrozen_accounts: "1", undecided_requests: "1" },
      ]);
    } finally {
      await db.end();
    }
  });

  const healthy = setupTestDatabase();

  it("exits 0 on a healthy database, after which the check query returns 0 and 0", async () => {
    const db = new pg.Client({ connectionString: healthy.url });
    await db.connect();
    try {
      await db.query(
        `INSERT INTO identity.users (id, email, "passwordHash", "createdAt")
         VALUES ('30000000-0000-4000-8000-000000000009', 'fresh@example.com', 'h', now())`,
      );
      await db.query(
        `INSERT INTO identity.outbox_events (id, "aggregateType", "aggregateId", "eventType", payload)
         VALUES ($1, 'password_reset_request', $2, 'user.password_reset_request_received', '{}')`,
        [pending, pending],
      );

      const run = psqlRunbook(healthy.url);

      expect(run.error).toBeUndefined();
      expect(run.status).toBe(0);
      expect((await db.query(VERIFICATION_QUERY)).rows).toEqual([
        { unfrozen_accounts: "0", undecided_requests: "0" },
      ]);
    } finally {
      await db.end();
    }
  });
});
