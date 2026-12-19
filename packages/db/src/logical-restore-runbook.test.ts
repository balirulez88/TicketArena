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

/** The host side of the `postgres` service's port mapping in docker-compose.yml. */
const COMPOSE_POSTGRES_PORT = "55432";
const COMPOSE_HOSTS = new Set(["localhost", "127.0.0.1"]);

interface PsqlInvocation {
  readonly command: string;
  readonly args: readonly string[];
  /** Handed over as PGPASSWORD, never in argv or the URL, so no failure message can print it. */
  readonly password: string;
}

/**
 * The psql that reaches the same server the test database was created on. Only the compose
 * endpoint is rewritten to the container's own address; any other configured endpoint needs a
 * local psql, and without one the test fails rather than run psql against a different server.
 * The probe runs only for such an endpoint, so the compose path never spawns a local psql.
 */
function psqlInvocation(url: string, localPsqlAvailable: () => boolean): PsqlInvocation {
  const target = new URL(url);
  const password = decodeURIComponent(target.password);
  target.password = "";
  const psqlArgs = [...PSQL_FLAGS, "-f", "-"];
  if (COMPOSE_HOSTS.has(target.hostname) && target.port === COMPOSE_POSTGRES_PORT) {
    target.hostname = "localhost";
    target.port = "5432";
    return {
      command: "docker",
      args: [
        "compose",
        "-f",
        resolve(repoRoot, "docker-compose.yml"),
        "exec",
        "-T",
        "-e",
        "PGPASSWORD",
        "postgres",
        "psql",
        target.toString(),
        ...psqlArgs,
      ],
      password,
    };
  }
  if (!localPsqlAvailable()) {
    throw new Error(
      `TEST_DATABASE_URL (${target.hostname}:${target.port || "5432"}) is not the docker-compose endpoint ` +
        `(localhost:${COMPOSE_POSTGRES_PORT}) and there is no psql on PATH to run the runbook against it`,
    );
  }
  return { command: "psql", args: [target.toString(), ...psqlArgs], password };
}

function localPsqlAvailable(): boolean {
  const probe = spawnSync("psql", ["--version"], { encoding: "utf8" });
  return probe.error === undefined && probe.status === 0;
}

/** Runs the runbook with the documented flags, the file on stdin. */
function psqlRunbook(url: string) {
  const { command, args, password } = psqlInvocation(url, localPsqlAvailable);
  return spawnSync(command, args, {
    input: runbook,
    encoding: "utf8",
    env: { ...process.env, PGPASSWORD: password },
  });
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

describe("the psql the runbook tests run", () => {
  const compose = "postgresql://ticketarena:s%40cret@localhost:55432/runbook_db";

  it("runs the compose container's psql, at its in-container address, for the compose endpoint", () => {
    for (const url of [compose, compose.replace("localhost", "127.0.0.1")]) {
      const invocation = psqlInvocation(url, () => {
        throw new Error("the compose endpoint must not probe for a local psql");
      });
      expect(invocation.command).toBe("docker");
      expect(invocation.args).toContain("postgresql://ticketarena@localhost:5432/runbook_db");
      expect(invocation.password).toBe("s@cret");
      expect(invocation.args.join(" ")).not.toContain("cret");
    }
  });

  it("runs a local psql against the configured URL for any other endpoint", () => {
    const invocation = psqlInvocation(
      "postgresql://ticketarena:s%40cret@db.example.test:6543/runbook_db",
      () => true,
    );
    expect(invocation.command).toBe("psql");
    expect(invocation.args[0]).toBe("postgresql://ticketarena@db.example.test:6543/runbook_db");
    expect(invocation.password).toBe("s@cret");
    expect(invocation.args.join(" ")).not.toContain("cret");
  });

  it("fails, naming the reason, when another endpoint is configured and no psql is on PATH", () => {
    expect(() =>
      psqlInvocation("postgresql://ticketarena:x@localhost:5433/runbook_db", () => false),
    ).toThrow(/not the docker-compose endpoint .* no psql on PATH/);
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

// The point-in-time restore procedure of the consumer-recovery runbook (ADR 0033): its commands
// must name consumers and scripts that exist, and its coverage query must run on the schema.
const RECOVERY_DOC = "docs/messaging/consumer-recovery.md";
const WORKER = "@ticketarena/worker";
const RESTORE_CONSUMERS = ["identity-password-reset-request", "notification-password-reset"];

/** The coverage check of step 2, character for character as the runbook prints it. */
const COVERAGE_QUERY =
  `SELECT (SELECT min(e."publishedAt") AT TIME ZONE 'UTC' FROM "identity"."outbox_events" e WHERE e."eventType" = 'user.password_reset_request_received' AND e."status" = 'PUBLISHED' AND e."publishedAt" >= (now() AT TIME ZONE 'UTC') - interval '14 days' ` +
  `AND NOT EXISTS (SELECT 1 FROM "identity"."password_reset_request_decisions" d WHERE d."requestId" = e."id") ` +
  `AND NOT EXISTS (SELECT 1 FROM "identity"."password_reset_tokens" t WHERE t."id" = e."id")) AS earliest_undecided_published, ` +
  `(SELECT min(e."publishedAt") AT TIME ZONE 'UTC' FROM "identity"."outbox_events" e WHERE e."eventType" = 'user.password_reset_requested' AND e."status" = 'PUBLISHED' AND e."publishedAt" >= (now() AT TIME ZONE 'UTC') - interval '14 days' ` +
  `AND NOT EXISTS (SELECT 1 FROM "notification"."notifications" n WHERE n."dedupeKey" = 'event:' || e."id" AND n."status" = 'SENT')) AS earliest_unmailed_published;`;

function restoreProcedure(): string {
  const text = readFileSync(resolve(repoRoot, RECOVERY_DOC), "utf8");
  const start = text.indexOf("### After a point-in-time restore of Postgres");
  const end = text.indexOf("## 3. Beyond the stream", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end);
}

describe("the point-in-time restore procedure", () => {
  it("gives commands whose consumers and scripts exist in the worker", () => {
    const procedure = restoreProcedure();
    for (const consumer of RESTORE_CONSUMERS) {
      expect(procedure).toContain(
        `pnpm --filter ${WORKER} consumer:recover --consumer ${consumer} --ignore-ack-floor`,
      );
    }
    expect(procedure).toContain(
      `pnpm --filter ${WORKER} outbox:republish --service identity --from `,
    );
    expect(procedure).toContain(
      `pnpm --filter ${WORKER} outbox:requeue --service identity --id <outbox id> --operator <your name> --reason "<what you fixed>"`,
    );
    expect(procedure).toContain("fly scale count 0 --app ticketarena-worker");
    expect(procedure).toContain("fly scale count 1 --app ticketarena-worker");
    expect(procedure).toContain(COVERAGE_QUERY);

    const consumers = readFileSync(resolve(repoRoot, "apps/worker/src/consumers.ts"), "utf8");
    for (const consumer of RESTORE_CONSUMERS) {
      expect(consumers).toContain(`consumer: "${consumer}"`);
    }
    const workerPackage: unknown = JSON.parse(
      readFileSync(resolve(repoRoot, "apps/worker/package.json"), "utf8"),
    );
    expect(workerPackage).toMatchObject({
      name: WORKER,
      scripts: {
        "consumer:recover": expect.any(String),
        "outbox:republish": expect.any(String),
        "outbox:requeue": expect.any(String),
      },
    });
  });

  const restored = setupTestDatabase();

  it("finds the earliest undecided request and unmailed link inside the 14-day window, as instants", async () => {
    const db = new pg.Client({ connectionString: restored.url });
    await db.connect();
    try {
      const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
      const event = async (id: string, eventType: string, publishedAt: Date) => {
        await db.query(
          `INSERT INTO identity.outbox_events (id, "aggregateType", "aggregateId", "eventType", payload, status, "publishedAt")
           VALUES ($1::uuid, 'password_reset_request', $1::text, $2, '{}', 'PUBLISHED', $3::timestamptz AT TIME ZONE 'UTC')`,
          [id, eventType, publishedAt.toISOString()],
        );
      };
      const mailRecord = async (eventId: string, status: "PENDING" | "SENT") => {
        await db.query(
          `INSERT INTO notification.notifications (id, "sourceEventId", "dedupeKey", channel, recipient, template, status, "createdAt")
           VALUES (gen_random_uuid(), $1::text, 'event:' || $1::text, 'EMAIL', 'user@example.com', 'password-reset', $2, now())`,
          [eventId, status],
        );
      };
      const intake = "user.password_reset_request_received";
      const mail = "user.password_reset_requested";
      const undecided = hoursAgo(2);
      const unmailed = hoursAgo(3);

      await event("50000000-0000-4000-8000-000000000001", intake, undecided);
      // Older than the republish tool's window: covered by "Beyond the 14 days", not by the query.
      await event("50000000-0000-4000-8000-000000000002", intake, hoursAgo(15 * 24));
      await event("50000000-0000-4000-8000-000000000003", intake, hoursAgo(5));
      await db.query(
        `INSERT INTO identity.password_reset_request_decisions ("requestId", outcome, "decidedAt")
         VALUES ('50000000-0000-4000-8000-000000000003', 'no_account', now())`,
      );
      await event("50000000-0000-4000-8000-000000000004", mail, hoursAgo(4));
      await mailRecord("50000000-0000-4000-8000-000000000004", "SENT");
      // A PENDING record is not a sent mail: it still needs its event.
      await event("50000000-0000-4000-8000-000000000005", mail, unmailed);
      await mailRecord("50000000-0000-4000-8000-000000000005", "PENDING");
      await event("50000000-0000-4000-8000-000000000006", mail, hoursAgo(1));
      await event("50000000-0000-4000-8000-000000000007", mail, hoursAgo(16 * 24));

      const { rows } = await db.query(COVERAGE_QUERY);
      expect(rows).toEqual([
        { earliest_undecided_published: undecided, earliest_unmailed_published: unmailed },
      ]);
      const types = await db.query(
        `SELECT pg_typeof(q.earliest_undecided_published)::text AS undecided, pg_typeof(q.earliest_unmailed_published)::text AS unmailed FROM (${COVERAGE_QUERY.slice(0, -1)}) q`,
      );
      expect(types.rows).toEqual([
        { undecided: "timestamp with time zone", unmailed: "timestamp with time zone" },
      ]);
    } finally {
      await db.end();
    }
  });
});
