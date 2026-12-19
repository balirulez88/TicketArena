import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setupTestDatabase } from "@ticketarena/test-infra";
import pg from "pg";
import { parse } from "pg-connection-string";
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

type Env = Readonly<Record<string, string | undefined>>;

interface PsqlInvocation {
  readonly command: string;
  readonly args: readonly string[];
  /** The password goes only here, as PGPASSWORD, never in argv, so no failure message prints it. */
  readonly env: Env;
}

/**
 * Connection parameters that would make psql pick its server or password from something other than
 * the host, port and password this helper reads, so it could not tell which server psql reaches.
 */
const UNFOLLOWED_PARAMETERS = ["hostaddr", "service", "passfile"] as const;

/**
 * Parameters the helper writes into the URL's authority and path from pg's reading, so psql cannot
 * read them differently. libpq lets a query `dbname`, `host`, `port`, `user` or `password` override
 * the authority and path, and decodes a raw `+` differently from pg; pg ignores `dbname` and reads
 * the database from the path, where the test fixture writes the database it created.
 */
const REWRITTEN_PARAMETERS = new Set(["dbname", "host", "port", "user", "password"]);

/** The query parameters other than the rewritten ones, as written, so they reach psql byte for byte. */
function keptQuery(search: string): string {
  return search
    .replace(/^\?/, "")
    .split("&")
    .filter((raw) => {
      // The name is decoded as pg-connection-string decodes it (`new URL(...).searchParams`, the
      // same form-urlencoded parser), so a parameter pg rewrites is recognised however it is spelt.
      const name = new URLSearchParams(raw).keys().next().value;
      return raw !== "" && (name === undefined || !REWRITTEN_PARAMETERS.has(name));
    })
    .join("&");
}

function psqlUrl(user: string, host: string, port: string, database: string, query: string) {
  const authority = `${encodeURIComponent(user)}@${host.includes(":") ? `[${host}]` : encodeURIComponent(host)}:${port}`;
  return `postgresql://${authority}/${encodeURIComponent(database)}${query === "" ? "" : `?${query}`}`;
}

/** What the fixture's `pg` connection uses, read with `pg`'s own parser. */
interface PgTarget {
  readonly host: string;
  readonly port: string;
  readonly user: string;
  readonly database: string;
  readonly password: string;
}

/**
 * The URL as `pg` reads it (pg-connection-string, the copy `pg` loads). A URL whose server the
 * runbook tests cannot know (a host list, `hostaddr`, `service`, `passfile`) is refused rather
 * than guessed.
 */
function pgTarget(url: string): PgTarget {
  const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(url)?.[1] ?? "";
  // A host list is not a URL to pg's parser, so it is named before the parser rejects it blindly.
  const listed = authority.slice(authority.lastIndexOf("@") + 1).includes(",");
  const config = listed ? undefined : parse(url);
  const host = config?.host ?? "";
  if (config === undefined || host.includes(",")) {
    throw new Error(
      "TEST_DATABASE_URL names more than one host; the runbook tests need exactly one",
    );
  }
  const unfollowed = UNFOLLOWED_PARAMETERS.find((name) => config[name] !== undefined);
  if (unfollowed !== undefined) {
    throw new Error(
      `TEST_DATABASE_URL sets "${unfollowed}", which the runbook tests cannot follow to pick the server ` +
        "or the password; give them as host, port and password instead",
    );
  }
  if (!config.database) {
    throw new Error("TEST_DATABASE_URL names no database in its path");
  }
  return {
    host,
    port: config.port || "5432",
    user: config.user ?? "",
    database: config.database,
    password: config.password ?? "",
  };
}

/**
 * The psql that reaches the same server, database, user and password the test fixture's `pg`
 * connection uses: psql gets `pg`'s effective values in a URL with no query override left to read
 * differently, so libpq and pg cannot diverge on a `+`, an empty query password or a `dbname`.
 * Only the compose endpoint is rewritten to the container's own address; any other configured
 * endpoint needs a local psql, and without one the test fails rather than run psql against a
 * different server. The probe runs only for such an endpoint, so the compose path never spawns a
 * local psql. With no password the inherited environment is passed unchanged, as `pg` then falls
 * back to it too.
 */
function psqlInvocation(
  url: string,
  localPsqlAvailable: () => boolean,
  inherited: Env = process.env,
): PsqlInvocation {
  const { host, port, user, database, password } = pgTarget(url);
  const env = password === "" ? { ...inherited } : { ...inherited, PGPASSWORD: password };
  const query = keptQuery(new URL(url).search);
  const psqlArgs = [...PSQL_FLAGS, "-f", "-"];
  if (COMPOSE_HOSTS.has(host) && port === COMPOSE_POSTGRES_PORT) {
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
        psqlUrl(user, "localhost", "5432", database, query),
        ...psqlArgs,
      ],
      env,
    };
  }
  if (!localPsqlAvailable()) {
    throw new Error(
      `TEST_DATABASE_URL (${host}:${port}) is not the docker-compose endpoint ` +
        `(localhost:${COMPOSE_POSTGRES_PORT}) and there is no psql on PATH to run the runbook against it`,
    );
  }
  return {
    command: "psql",
    args: [psqlUrl(user, host, port, database, query), ...psqlArgs],
    env,
  };
}

function localPsqlAvailable(): boolean {
  const probe = spawnSync("psql", ["--version"], { encoding: "utf8" });
  return probe.error === undefined && probe.status === 0;
}

/** Runs a runbook with the documented flags, the file on stdin. */
function psqlRunbook(url: string, sql: string = runbook) {
  const { command, args, env } = psqlInvocation(url, localPsqlAvailable);
  return spawnSync(command, args, { input: sql, encoding: "utf8", env });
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
      expect(invocation.env).toMatchObject({ PGPASSWORD: "s@cret" });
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
    expect(invocation.env).toMatchObject({ PGPASSWORD: "s@cret" });
    expect(invocation.args.join(" ")).not.toContain("cret");
  });

  it("picks by the effective host and port: query overrides win over the authority", () => {
    const toCompose = psqlInvocation(
      "postgresql://ticketarena@db.example.test:6543/runbook_db?host=127.0.0.1&port=55432",
      () => {
        throw new Error("the compose endpoint must not probe for a local psql");
      },
    );
    expect(toCompose.command).toBe("docker");
    expect(toCompose.args).toContain("postgresql://ticketarena@localhost:5432/runbook_db");

    const awayFromCompose = psqlInvocation(
      "postgresql://ticketarena@localhost:55432/runbook_db?host=db.example.test&port=6543",
      () => true,
    );
    expect(awayFromCompose.command).toBe("psql");
    expect(awayFromCompose.args[0]).toBe(
      "postgresql://ticketarena@db.example.test:6543/runbook_db",
    );

    expect(() =>
      psqlInvocation("postgresql://ticketarena@localhost:55432/runbook_db?port=5433", () => false),
    ).toThrow(/\(localhost:5433\) is not the docker-compose endpoint/);
  });

  it("passes a query password only as PGPASSWORD, winning over the userinfo one", () => {
    for (const url of [
      "postgresql://ticketarena:userinfo-test-pw@localhost:55432/runbook_db?password=query-test-pw",
      "postgresql://ticketarena@db.example.test:6543/runbook_db?sslmode=disable&password=query-test-pw",
    ]) {
      const invocation = psqlInvocation(url, () => true, { PGPASSWORD: "inherited-test-pw" });
      const argv = invocation.args.join(" ");
      expect(argv).not.toContain("query-test-pw");
      expect(argv).not.toContain("userinfo-test-pw");
      expect(argv).not.toContain("password");
      expect(invocation.env).toMatchObject({ PGPASSWORD: "query-test-pw" });
    }
  });

  it("leaves the inherited PGPASSWORD alone when the URL has no password", () => {
    for (const url of [
      "postgresql://ticketarena@localhost:55432/runbook_db",
      "postgresql://ticketarena@db.example.test:6543/runbook_db",
    ]) {
      const withInherited = psqlInvocation(url, () => true, {
        PGPASSWORD: "inherited-test-pw",
        OTHER: "kept",
      });
      expect(withInherited.env).toEqual({ PGPASSWORD: "inherited-test-pw", OTHER: "kept" });
      const without = psqlInvocation(url, () => true, { OTHER: "kept" });
      expect(without.env).toEqual({ OTHER: "kept" });
    }
  });

  it("refuses a URL whose server it cannot pick from host and port alone, naming the reason", () => {
    for (const parameter of ["hostaddr=127.0.0.1", "service=runbook", "passfile=/tmp/pgpass"]) {
      const name = parameter.slice(0, parameter.indexOf("="));
      expect(() =>
        psqlInvocation(
          `postgresql://ticketarena@localhost:55432/runbook_db?${parameter}`,
          () => true,
        ),
      ).toThrow(new RegExp(`TEST_DATABASE_URL sets "${name}"`));
    }
    for (const url of [
      "postgresql://ticketarena@localhost:55432,db.example.test:6543/runbook_db",
      "postgresql://ticketarena@localhost:55432/runbook_db?host=localhost,db.example.test",
    ]) {
      expect(() => psqlInvocation(url, () => true)).toThrow(
        /TEST_DATABASE_URL names more than one host/,
      );
    }
  });

  it("passes the password pg uses: a raw plus is a space, and an empty query password falls back", () => {
    const plus = psqlInvocation(
      "postgresql://ticketarena:userinfo-test-pw@db.example.test:6543/runbook_db?options=-c%20search_path%3Dx&password=a+b%20c%2B",
      () => true,
      {},
    );
    expect(plus.env).toEqual({ PGPASSWORD: "a b c+" });
    expect(plus.args[0]).toBe(
      "postgresql://ticketarena@db.example.test:6543/runbook_db?options=-c%20search_path%3Dx",
    );
    for (const url of [
      "postgresql://ticketarena:userinfo-test-pw@localhost:55432/runbook_db?password=",
      "postgresql://ticketarena:userinfo-test-pw@db.example.test:6543/runbook_db?password=",
    ]) {
      const empty = psqlInvocation(url, () => true, { PGPASSWORD: "inherited-test-pw" });
      expect(empty.env).toEqual({ PGPASSWORD: "userinfo-test-pw" });
      expect(empty.args.join(" ")).not.toContain("password");
    }
    // A malformed escape is not an error to pg: it reads the characters as written.
    expect(
      psqlInvocation("postgresql://ticketarena:%zz@db.example.test:6543/runbook_db", () => true, {})
        .env,
    ).toEqual({ PGPASSWORD: "%zz" });

    expect(() =>
      psqlInvocation(
        "postgresql://ticketarena@localhost:55432/runbook_db?host=db+1.example.test",
        () => false,
      ),
    ).toThrow(/\(db 1\.example\.test:55432\) is not the docker-compose endpoint/);
  });

  it("targets the database in the URL path, never a dbname query parameter", () => {
    for (const url of [
      "postgresql://ticketarena@localhost:55432/runbook_db?dbname=other",
      "postgresql://ticketarena@db.example.test:6543/runbook_db?dbname=other&sslmode=disable",
    ]) {
      const invocation = psqlInvocation(url, () => true);
      const target = invocation.args.find((arg) => arg.startsWith("postgresql://"));
      expect(target).toBeDefined();
      expect(new URL(`${target}`).pathname).toBe("/runbook_db");
      expect(invocation.args.join(" ")).not.toContain("dbname");
      expect(invocation.args.join(" ")).not.toContain("other");
    }
  });

  it("parses the URL with the same pg-connection-string pg itself loads", () => {
    const fromHere = createRequire(__filename).resolve("pg-connection-string");
    const fromPg = createRequire(createRequire(__filename).resolve("pg")).resolve(
      "pg-connection-string",
    );
    expect(realpathSync(fromHere)).toBe(realpathSync(fromPg));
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

  it("reaches the fixture's generated database even when the URL also says dbname=postgres", () => {
    const generated = new URL(healthy.url).pathname.slice(1);
    const conflicting = new URL(healthy.url);
    conflicting.searchParams.append("dbname", "postgres");

    const run = psqlRunbook(conflicting.toString(), "SELECT current_database();");

    expect(run.error).toBeUndefined();
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(generated);
  });
});

// The point-in-time restore procedure of the consumer-recovery runbook (ADR 0033): its commands
// must name consumers and scripts that exist, and its coverage query must run on the schema.
const RECOVERY_DOC = "docs/messaging/consumer-recovery.md";
const WORKER = "@ticketarena/worker";
const RESTORE_CONSUMERS = ["identity-password-reset-request", "notification-password-reset"];
/**
 * Takes the web app off the database: Vercel has no scale-to-zero and the repo no maintenance mode.
 * The runbook leaves the token to the CLI's VERCEL_TOKEN environment variable, so it never shows in
 * argv (`ps`) or the shell history; the workflow passes the same commands with this flag.
 */
const TOKEN_FLAG = ' --token="$VERCEL_TOKEN"';
const WEB_STOP = "vercel env rm DATABASE_URL production --yes";
const WEB_START = "vercel env add DATABASE_URL production";
const VERCEL_DEPLOY = [
  "vercel pull --yes --environment=production",
  "vercel build --prod",
  "vercel deploy --prebuilt --prod",
] as const;
/** The deploy workflow's `name:`: frozen before the restore, so no push migrates or starts anything. */
const DEPLOY_WORKFLOW = "Deploy";
const FREEZE_DEPLOYS = `gh workflow disable ${DEPLOY_WORKFLOW}`;
const THAW_DEPLOYS = `gh workflow enable ${DEPLOY_WORKFLOW}`;

/** The coverage check of step 2, character for character as the runbook prints it. */
const COVERAGE_QUERY =
  `SELECT (SELECT min(e."publishedAt") AT TIME ZONE 'UTC' FROM "identity"."outbox_events" e WHERE e."eventType" = 'user.password_reset_request_received' AND e."status" = 'PUBLISHED' AND e."publishedAt" >= (now() AT TIME ZONE 'UTC') - interval '14 days' ` +
  `AND NOT EXISTS (SELECT 1 FROM "identity"."password_reset_request_decisions" d WHERE d."requestId" = e."id") ` +
  `AND NOT EXISTS (SELECT 1 FROM "identity"."password_reset_tokens" t WHERE t."id" = e."id")) AS earliest_undecided_published, ` +
  `(SELECT min(e."publishedAt") AT TIME ZONE 'UTC' FROM "identity"."outbox_events" e WHERE e."eventType" = 'user.password_reset_requested' AND e."status" = 'PUBLISHED' AND e."publishedAt" >= (now() AT TIME ZONE 'UTC') - interval '14 days' ` +
  `AND NOT EXISTS (SELECT 1 FROM "notification"."notifications" n WHERE n."dedupeKey" = 'event:' || e."id" AND n."status" = 'SENT')) AS earliest_unmailed_published;`;

/** Where the procedure cannot go on safely, it stops and hands over to ticket 94. */
const TICKET_94 = "../../issues/94-point-in-time-restore-recovery-for-every-consumer.md";
/** The migration that gives reset requests their snapshot: the restore point must have it. */
const SNAPSHOT_MIGRATION = "20261218200000_identity_reset_request_snapshot";
const MIGRATION_CHECK = `SELECT finished_at FROM "_prisma_migrations" WHERE migration_name = '${SNAPSHOT_MIGRATION}' AND finished_at IS NOT NULL AND rolled_back_at IS NULL;`;
/** The recovery checkout must hold the runbooks and the reset consumers the steps run. */
const SOURCE_CHECK =
  "test -f packages/db/prisma/runbooks/restore-invalidate-reset-tokens.sql && test -f packages/db/prisma/runbooks/restore-revoke-sessions.sql && " +
  `grep -q 'consumer: "identity-password-reset-request"' apps/worker/src/consumers.ts && grep -q 'consumer: "notification-password-reset"' apps/worker/src/consumers.ts && echo ok`;
const PRODUCTION_WORKTREE = "git worktree add ../ticketarena-production-web <commit>";
/** The pulled `.vercel/` (with the production env file) is untracked, so it goes before the worktree. */
const PRODUCTION_WORKTREE_REMOVAL =
  "rm -rf ../ticketarena-production-web/.vercel && git worktree remove ../ticketarena-production-web";
/** Stated once in step 1; the re-check's undo, step 4's back-out and step 7 each end with it. */
const CLEANUP_RULE = "Every exit path ends with the cleanup";
const CLEANUP_REFUSED = "git -C ../ticketarena-production-web status";
/** Checked before anything stops: a missing stream has no bootstrap here. */
const STREAM_CHECK = "nats stream info TICKETARENA --json";
/**
 * The web logger's exact lines for a password write, as they appear in a JSON log line: matched
 * with their quotes, so "password reset request recorded" or "sign-in refused: the password
 * changed meanwhile" never match. The intent line is logged inside the transaction, before the
 * commit, so a function killed after the commit still leaves one.
 */
const WEB_LOGGER_NAME = "web";
const PASSWORD_WRITE_MESSAGES = [
  "password write committing",
  "password reset",
  "password changed",
] as const;
/** Step 4 goes on only when no reset row of the window is still PUBLISHED. */
const REPUBLISH_CHECK =
  `SELECT count(*) AS unmoved_rows FROM "identity"."outbox_events" WHERE "status" = 'PUBLISHED' AND "eventType" IN ('user.password_reset_request_received', 'user.password_reset_requested') ` +
  `AND "publishedAt" >= '<the same --from>'::timestamptz AT TIME ZONE 'UTC';`;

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

    // Deploys are frozen and both apps come off the database before the restore and its runbooks,
    // and come back after them, deploys last; the web app's redeploy is the deploy workflow's own
    // install steps and three commands, with the token left to the environment.
    const runbooks = procedure.indexOf(TOKEN_COMMAND);
    for (const stop of [FREEZE_DEPLOYS, WEB_STOP, "fly scale count 0 --app ticketarena-worker"]) {
      expect(procedure.indexOf(stop)).toBeGreaterThanOrEqual(0);
      expect(procedure.indexOf(stop)).toBeLessThan(runbooks);
    }
    for (const start of [WEB_START, "fly scale count 1 --app ticketarena-worker"]) {
      expect(procedure.lastIndexOf(start)).toBeGreaterThan(runbooks);
      expect(procedure.lastIndexOf(THAW_DEPLOYS)).toBeGreaterThan(procedure.lastIndexOf(start));
    }
    const workflow = readFileSync(resolve(repoRoot, ".github/workflows/deploy.yml"), "utf8");
    expect(workflow).toMatch(new RegExp(`^name: ${DEPLOY_WORKFLOW}$`, "m"));
    for (const command of VERCEL_DEPLOY) {
      expect(procedure).toContain(command);
      expect(workflow).toContain(`${command}${TOKEN_FLAG}`);
    }
    for (const command of [WEB_STOP, WEB_START, ...VERCEL_DEPLOY]) {
      expect(procedure).not.toContain(`${command} --token`);
    }
    const vercelInstall = /^\s*(npm install --global vercel@\S+)$/m.exec(workflow)?.[1];
    expect(vercelInstall).toBeDefined();
    for (const install of ["pnpm install --frozen-lockfile", `${vercelInstall}`]) {
      expect(workflow).toContain(install);
      expect(procedure.indexOf(install)).toBeGreaterThanOrEqual(0);
      expect(procedure.indexOf(install)).toBeLessThan(procedure.indexOf(WEB_STOP));
    }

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

  it("stops and points to ticket 94 wherever it cannot go on safely", () => {
    const procedure = restoreProcedure();
    const step = (n: number) => procedure.indexOf(`\n${n}. **`);
    const stops = (from: number, to: number) => {
      const text = procedure.slice(from, to);
      expect(text).toMatch(/stop\s+here/);
      expect(text).toContain(TICKET_94);
    };

    // Before anything stops, every stop whose facts are known in advance: the recovery source, the
    // restore point's schema, the stream, and the web app's logs since the restore point.
    const preCheck = procedure.slice(0, step(1));
    for (const check of [SOURCE_CHECK, MIGRATION_CHECK, STREAM_CHECK]) {
      expect(preCheck.indexOf(check)).toBeGreaterThan(0);
    }
    expect(preCheck).toContain(`"name":"${WEB_LOGGER_NAME}"`);
    for (const message of PASSWORD_WRITE_MESSAGES) {
      expect(preCheck).toContain(`"msg":"${message}"`);
    }
    expect(preCheck).toContain("runtime-log retention");
    // The columns are prisma's own, read the same way by reset-request-migrations.test.ts.
    expect(existsSync(resolve(repoRoot, "packages/db/prisma/migrations", SNAPSHOT_MIGRATION))).toBe(
      true,
    );
    expect(procedure.indexOf(FREEZE_DEPLOYS)).toBeGreaterThan(step(1));
    stops(procedure.indexOf(MIGRATION_CHECK), step(1));
    // The old web deploys from its own worktree; the recovery checkout never changes.
    expect(procedure).toContain(PRODUCTION_WORKTREE);
    expect(procedure).not.toContain("git checkout");

    // The logs are checked again from the pre-check up to the moment just before the restore,
    // across every deployment of the project, and the stream once more.
    const step1 = procedure.slice(step(1), step(2));
    const recheck = step1.indexOf("Re-check, immediately before the restore");
    expect(recheck).toBeGreaterThan(0);
    expect(step1.indexOf("all of the project's deployments", recheck)).toBeGreaterThan(recheck);
    expect(step1.indexOf(STREAM_CHECK, recheck)).toBeGreaterThan(recheck);
    expect(step1.indexOf("Only then restore")).toBeGreaterThan(recheck);
    stops(step(1) + recheck, step(2));
    // Vercel's log view lags: the re-check waits before it reads the logs.
    expect(step1.slice(recheck)).toMatch(/wait 5 minutes/);
    // The pulled production env file goes on every exit path, by one rule stated once in step 1.
    const cleanup = step1.indexOf(CLEANUP_RULE);
    expect(cleanup).toBeGreaterThan(step1.indexOf(PRODUCTION_WORKTREE));
    expect(cleanup).toBeLessThan(recheck);
    expect(step1.indexOf(PRODUCTION_WORKTREE_REMOVAL)).toBeGreaterThan(cleanup);
    expect(step1.indexOf(CLEANUP_REFUSED)).toBeGreaterThan(cleanup);
    expect(procedure.split(PRODUCTION_WORKTREE_REMOVAL)).toHaveLength(2);
    expect(step1.slice(recheck)).toMatch(/end\s+with\s+the\s+cleanup/);
    const step7 = procedure.slice(step(7), procedure.indexOf("The worker goes first", step(7)));
    expect(step7).toMatch(/end\s+with\s+step\s+1's\s+cleanup/);
    // After the restore nothing stops on a fact that was known before it: no write-back of a
    // password, and no stream check, in steps 2 and 3.
    for (const after of [procedure.slice(step(2), step(3)), procedure.slice(step(3), step(4))]) {
      expect(after).not.toMatch(/stop\s+here/);
    }
    for (const removed of ["\\copy", "PRE_RESTORE_URL", "pre-restore-hashes", "revived password"]) {
      expect(procedure).not.toContain(removed);
    }
    const step3 = procedure.slice(step(3), step(4));
    // first_ts is a hint only; the window is always re-published, then verified.
    expect(step3).toContain("never skips step 4");
    expect(step3).not.toContain("covers both when");
    // A row in the 14-day window's first minutes never yields a --from the script refuses.
    expect(step3).toMatch(/now\s+minus\s+14\s+days\s+plus\s+5\s+minutes/);
    const step4 = procedure.slice(step(4), step(5));
    expect(step4).toContain(REPUBLISH_CHECK);
    // A --from past the 14-day boundary stops; no retry with the start the error names.
    stops(step(4), step(5));
    expect(step4).not.toContain("pass that");
    expect(step4).toContain("Do not run it again with the start the error names");
    // The one stop after the restore backs out to the state before it: in place, to Neon's backup
    // branch, with the restore runbooks run on it before any app points at it; and the back-out
    // ends with the cleanup before the paragraph that goes on.
    expect(step4).toContain("Back out");
    expect(step4).toContain("pre-restore");
    const backOut = step4.slice(
      step4.indexOf("Back out"),
      step4.indexOf("That ends the back-out."),
    );
    expect(backOut).toContain("Neon's automatic backup branch");
    for (const runbook of ["restore-invalidate-reset-tokens.sql", "restore-revoke-sessions.sql"]) {
      expect(backOut.indexOf(runbook)).toBeGreaterThan(0);
      expect(backOut.indexOf(runbook)).toBeLessThan(backOut.indexOf("Then point the apps back"));
    }
    expect(backOut).toMatch(/end\s+with\s+step\s+1's\s+cleanup/);
    expect(step4.indexOf("Otherwise, go on only when the script exited 0")).toBeGreaterThan(
      step4.indexOf("That ends the back-out."),
    );
    expect(step4.indexOf(REPUBLISH_CHECK)).toBeGreaterThan(
      step4.indexOf("Otherwise, go on only when the script exited 0"),
    );
  });

  it("stops on the exact lines the web app logs for a password write", () => {
    const logger = readFileSync(resolve(repoRoot, "apps/web/src/server/logger.ts"), "utf8");
    expect(logger).toContain(`name: "${WEB_LOGGER_NAME}"`);
    const service = readFileSync(
      resolve(repoRoot, "apps/web/src/server/identity/password-reset.ts"),
      "utf8",
    );
    for (const message of PASSWORD_WRITE_MESSAGES) {
      expect(service).toMatch(
        new RegExp(`logger\\.info\\(\\{ userId(: [\\w.]+)? \\}, "${message}"\\)`),
      );
    }
  });

  const schemaCheck = setupTestDatabase();

  it("runs its re-publish check on the migrated schema: 0 only once no row of the window is PUBLISHED", async () => {
    const db = new pg.Client({ connectionString: schemaCheck.url });
    await db.connect();
    try {
      const from = new Date(Date.now() - 3_600_000);
      await db.query(
        `INSERT INTO identity.outbox_events (id, "aggregateType", "aggregateId", "eventType", payload, status, "publishedAt")
         VALUES ('51000000-0000-4000-8000-000000000001', 'password_reset_request', 'r', 'user.password_reset_requested', '{}', 'PUBLISHED', $1::timestamptz AT TIME ZONE 'UTC')`,
        [new Date(from.getTime() + 60_000).toISOString()],
      );
      const check = REPUBLISH_CHECK.replace("<the same --from>", from.toISOString());
      expect((await db.query(check)).rows).toEqual([{ unmoved_rows: "1" }]);
      await db.query(`UPDATE identity.outbox_events SET status = 'PENDING', "publishedAt" = NULL`);
      expect((await db.query(check)).rows).toEqual([{ unmoved_rows: "0" }]);
    } finally {
      await db.end();
    }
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

// The reset-token runbook both restore procedures run before the apps start (ADR 0033): a restore
// brings back `usedAt` and `invalidatedAt` as of the restore point, so every link still usable
// then is invalidated and its user requests a new one.
const TOKEN_RUNBOOK = "packages/db/prisma/runbooks/restore-invalidate-reset-tokens.sql";
const tokenRunbook = readFileSync(resolve(repoRoot, TOKEN_RUNBOOK), "utf8");
const TOKEN_COMMAND = `psql "$DATABASE_URL" ${PSQL_FLAGS.join(" ")} -f ${TOKEN_RUNBOOK}`;
/** The check the docs and the runbook header require before the apps start: 0. */
const USABLE_TOKENS_QUERY = `SELECT count(*) AS usable_reset_tokens FROM "identity"."password_reset_tokens" WHERE "usedAt" IS NULL AND "invalidatedAt" IS NULL AND "expiresAt" > now();`;

describe("the reset-token runbook after a restore", () => {
  it("is the SQL the restore procedures link, run with the command and checked with the query they give", () => {
    for (const doc of [...DOCS, RECOVERY_DOC]) {
      const text = readFileSync(resolve(repoRoot, doc), "utf8");
      expect(text).toContain(`prisma/runbooks/restore-invalidate-reset-tokens.sql`);
      expect(text).toContain(TOKEN_COMMAND);
      expect(text).toContain(USABLE_TOKENS_QUERY);
    }
    expect(restoreProcedure()).toContain(TOKEN_COMMAND);
    expect(tokenRunbook).toContain(TOKEN_COMMAND);
    expect(tokenRunbook).toContain(`--   ${USABLE_TOKENS_QUERY}`);
  });

  const restored = setupTestDatabase();

  it("invalidates only the usable token, the check returns 0, and a second run changes nothing", async () => {
    const db = new pg.Client({ connectionString: restored.url });
    await db.connect();
    try {
      const user = "30000000-0000-4000-8000-000000000021";
      const token = {
        usable: "60000000-0000-4000-8000-000000000001",
        used: "60000000-0000-4000-8000-000000000002",
        invalidated: "60000000-0000-4000-8000-000000000003",
        expired: "60000000-0000-4000-8000-000000000004",
      };
      await db.query(
        `INSERT INTO identity.users (id, email, "passwordHash", "createdAt")
         VALUES ($1, 'restored@example.com', 'h', now())`,
        [user],
      );
      await db.query(
        `INSERT INTO identity.password_reset_tokens (id, "userId", "tokenHash", "createdAt", "expiresAt", "usedAt", "invalidatedAt")
         VALUES ($2, $1, 'hash-usable', now() - interval '5 minutes', now() + interval '25 minutes', NULL, NULL),
                ($3, $1, 'hash-used', now() - interval '5 minutes', now() + interval '25 minutes', '2027-01-06T00:00:00.000Z', NULL),
                ($4, $1, 'hash-invalidated', now() - interval '5 minutes', now() + interval '25 minutes', NULL, '2027-01-06T00:00:00.000Z'),
                ($5, $1, 'hash-expired', now() - interval '40 minutes', now() - interval '10 minutes', NULL, NULL)`,
        [user, token.usable, token.used, token.invalidated, token.expired],
      );
      const tokens = async () =>
        (
          await db.query<{ id: string; usedAt: Date | null; invalidatedAt: Date | null }>(
            `SELECT id, "usedAt", "invalidatedAt" FROM identity.password_reset_tokens ORDER BY id`,
          )
        ).rows;
      const before = new Date((await db.query<{ now: Date }>("SELECT now()")).rows[0]?.now ?? 0);

      const first = psqlRunbook(restored.url, tokenRunbook);

      expect(first.error).toBeUndefined();
      expect(first.status).toBe(0);
      const afterFirst = await tokens();
      expect(afterFirst).toEqual([
        { id: token.usable, usedAt: null, invalidatedAt: expect.any(Date) },
        { id: token.used, usedAt: new Date("2027-01-06T00:00:00.000Z"), invalidatedAt: null },
        {
          id: token.invalidated,
          usedAt: null,
          invalidatedAt: new Date("2027-01-06T00:00:00.000Z"),
        },
        { id: token.expired, usedAt: null, invalidatedAt: null },
      ]);
      expect(afterFirst[0]?.invalidatedAt?.getTime()).toBeGreaterThanOrEqual(before.getTime());
      expect((await db.query(USABLE_TOKENS_QUERY)).rows).toEqual([{ usable_reset_tokens: "0" }]);

      const second = psqlRunbook(restored.url, tokenRunbook);

      expect(second.status).toBe(0);
      expect(await tokens()).toEqual(afterFirst);
    } finally {
      await db.end();
    }
  });
});

// The session runbook both restore procedures run in the same step as the token runbook: a restore
// brings back every session revoked after the restore point (a sign-out everywhere, and the
// revocations of a password reset or change), so every live session is revoked and its user signs
// in again. A revoked session is refused like any other (`a revoked ta_auth is a guest`,
// apps/web/src/server/routers/account.test.ts).
const SESSION_RUNBOOK = "packages/db/prisma/runbooks/restore-revoke-sessions.sql";
const sessionRunbook = readFileSync(resolve(repoRoot, SESSION_RUNBOOK), "utf8");
const SESSION_COMMAND = `psql "$DATABASE_URL" ${PSQL_FLAGS.join(" ")} -f ${SESSION_RUNBOOK}`;
/** The check the docs and the runbook header require before the apps start: 0. */
const LIVE_SESSIONS_QUERY = `SELECT count(*) AS live_user_sessions FROM "identity"."user_sessions" WHERE "revokedAt" IS NULL AND "expiresAt" > now();`;

describe("the session runbook after a restore", () => {
  it("is the SQL the restore procedures link, run with the command and checked with the query they give", () => {
    for (const doc of [...DOCS, RECOVERY_DOC]) {
      const text = readFileSync(resolve(repoRoot, doc), "utf8");
      expect(text).toContain("prisma/runbooks/restore-revoke-sessions.sql");
      expect(text).toContain(SESSION_COMMAND);
      expect(text).toContain(LIVE_SESSIONS_QUERY);
    }
    expect(restoreProcedure()).toContain(SESSION_COMMAND);
    expect(sessionRunbook).toContain(SESSION_COMMAND);
    expect(sessionRunbook).toContain(`--   ${LIVE_SESSIONS_QUERY}`);
    expect(sessionRunbook).toMatch(/^BEGIN;$/m);
    expect(sessionRunbook).toMatch(/^COMMIT;$/m);
  });

  const restored = setupTestDatabase();

  it("revokes only the live session, the check returns 0, and a second run changes nothing", async () => {
    const db = new pg.Client({ connectionString: restored.url });
    await db.connect();
    try {
      const user = "30000000-0000-4000-8000-000000000031";
      const session = {
        live: "70000000-0000-4000-8000-000000000001",
        revoked: "70000000-0000-4000-8000-000000000002",
        expired: "70000000-0000-4000-8000-000000000003",
      };
      await db.query(
        `INSERT INTO identity.users (id, email, "passwordHash", "createdAt")
         VALUES ($1, 'sessions@example.com', 'h', now())`,
        [user],
      );
      await db.query(
        `INSERT INTO identity.user_sessions (id, "userId", "tokenHash", "createdAt", "expiresAt", "revokedAt")
         VALUES ($2, $1, 'hash-live', now() - interval '1 day', now() + interval '29 days', NULL),
                ($3, $1, 'hash-revoked', now() - interval '1 day', now() + interval '29 days', '2027-01-06T00:00:00.000Z'),
                ($4, $1, 'hash-expired', now() - interval '31 days', now() - interval '1 day', NULL)`,
        [user, session.live, session.revoked, session.expired],
      );
      const sessions = async () =>
        (
          await db.query<{ id: string; revokedAt: Date | null }>(
            `SELECT id, "revokedAt" FROM identity.user_sessions ORDER BY id`,
          )
        ).rows;
      const before = new Date((await db.query<{ now: Date }>("SELECT now()")).rows[0]?.now ?? 0);

      const first = psqlRunbook(restored.url, sessionRunbook);

      expect(first.error).toBeUndefined();
      expect(first.status).toBe(0);
      const afterFirst = await sessions();
      expect(afterFirst).toEqual([
        { id: session.live, revokedAt: expect.any(Date) },
        { id: session.revoked, revokedAt: new Date("2027-01-06T00:00:00.000Z") },
        { id: session.expired, revokedAt: null },
      ]);
      expect(afterFirst[0]?.revokedAt?.getTime()).toBeGreaterThanOrEqual(before.getTime());
      expect((await db.query(LIVE_SESSIONS_QUERY)).rows).toEqual([{ live_user_sessions: "0" }]);

      const second = psqlRunbook(restored.url, sessionRunbook);

      expect(second.error).toBeUndefined();
      expect(second.status).toBe(0);
      expect(await sessions()).toEqual(afterFirst);
    } finally {
      await db.end();
    }
  });
});
