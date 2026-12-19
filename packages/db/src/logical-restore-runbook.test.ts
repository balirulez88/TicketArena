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

interface QueryParameter {
  readonly name: string;
  readonly value: string;
  /** As written in the URL, so a kept parameter reaches psql byte for byte. */
  readonly raw: string;
}

/**
 * A URI's query as libpq reads it: percent-decoding only. URLSearchParams decodes it as a form body,
 * where `+` is a space, which would turn a password `a+b` into `a b`.
 */
function queryParameters(search: string): QueryParameter[] {
  return search
    .replace(/^\?/, "")
    .split("&")
    .filter((raw) => raw !== "")
    .map((raw) => {
      const equals = raw.indexOf("=");
      return {
        name: percentDecoded(equals < 0 ? raw : raw.slice(0, equals)),
        value: equals < 0 ? "" : percentDecoded(raw.slice(equals + 1)),
        raw,
      };
    });
}

/** decodeURIComponent's bare "URI malformed" names nothing; this names the setting to fix. */
function percentDecoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch (error) {
    if (error instanceof URIError) {
      throw new Error(
        "TEST_DATABASE_URL has a malformed percent-escape (a % not followed by two hex digits)",
      );
    }
    throw error;
  }
}

function keptQuery(query: readonly QueryParameter[], dropped: readonly string[]): string {
  return query
    .filter((parameter) => !dropped.includes(parameter.name))
    .map((parameter) => parameter.raw)
    .join("&");
}

/**
 * The psql that reaches the same server the test database was created on. A PostgreSQL URI's
 * `host`, `port` and `password` query parameters override its authority, as `pg` and libpq read
 * it, so the choice and the password use those effective values. Only the compose endpoint is
 * rewritten to the container's own address; any other configured endpoint needs a local psql, and
 * without one the test fails rather than run psql against a different server. The probe runs only
 * for such an endpoint, so the compose path never spawns a local psql. With no password in the
 * URL the inherited environment is passed unchanged, so a PGPASSWORD or .pgpass set up outside
 * still authenticates. A URL whose server this choice cannot know (a host list, `hostaddr`,
 * `service`, `passfile`) is refused rather than guessed.
 */
function psqlInvocation(
  url: string,
  localPsqlAvailable: () => boolean,
  inherited: Env = process.env,
): PsqlInvocation {
  const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(url)?.[1] ?? "";
  if (authority.slice(authority.lastIndexOf("@") + 1).includes(",")) {
    throw new Error(
      "TEST_DATABASE_URL names more than one host; the runbook tests need exactly one",
    );
  }
  const target = new URL(url);
  const query = queryParameters(target.search);
  for (const name of UNFOLLOWED_PARAMETERS) {
    if (query.some((parameter) => parameter.name === name)) {
      throw new Error(
        `TEST_DATABASE_URL sets "${name}", which the runbook tests cannot follow to pick the server ` +
          "or the password; give them as host, port and password instead",
      );
    }
  }
  const lastValue = (name: string) => query.findLast((parameter) => parameter.name === name)?.value;
  const queryHost = lastValue("host");
  if (queryHost?.includes(",")) {
    throw new Error(
      "TEST_DATABASE_URL names more than one host; the runbook tests need exactly one",
    );
  }
  const password = lastValue("password") ?? percentDecoded(target.password);
  const env = password === "" ? { ...inherited } : { ...inherited, PGPASSWORD: password };
  const host = queryHost ?? target.hostname;
  const port = lastValue("port") ?? (target.port || "5432");
  const psqlArgs = [...PSQL_FLAGS, "-f", "-"];
  target.password = "";
  if (COMPOSE_HOSTS.has(host) && port === COMPOSE_POSTGRES_PORT) {
    target.hostname = "localhost";
    target.port = "5432";
    target.search = keptQuery(query, ["password", "host", "port"]);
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
      env,
    };
  }
  target.search = keptQuery(query, ["password"]);
  if (!localPsqlAvailable()) {
    throw new Error(
      `TEST_DATABASE_URL (${host}:${port}) is not the docker-compose endpoint ` +
        `(localhost:${COMPOSE_POSTGRES_PORT}) and there is no psql on PATH to run the runbook against it`,
    );
  }
  return { command: "psql", args: [target.toString(), ...psqlArgs], env };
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
      "postgresql://ticketarena@localhost:55432/runbook_db?host=db.example.test&port=6543",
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

  it("percent-decodes the query as libpq does: a plus stays a plus, and kept parameters pass unchanged", () => {
    const invocation = psqlInvocation(
      "postgresql://ticketarena@db.example.test:6543/runbook_db?options=-c%20search_path%3Dx&password=a+b%20c%2B",
      () => true,
      {},
    );
    expect(invocation.env).toEqual({ PGPASSWORD: "a+b c+" });
    expect(invocation.args[0]).toBe(
      "postgresql://ticketarena@db.example.test:6543/runbook_db?options=-c%20search_path%3Dx",
    );

    const plusHost = psqlInvocation(
      "postgresql://ticketarena@localhost:55432/runbook_db?host=db+1.example.test",
      () => true,
    );
    expect(plusHost.command).toBe("psql");
    expect(() =>
      psqlInvocation(
        "postgresql://ticketarena@localhost:55432/runbook_db?host=db+1.example.test",
        () => false,
      ),
    ).toThrow(/\(db\+1\.example\.test:55432\) is not the docker-compose endpoint/);
  });

  it("refuses a URL with a malformed percent-escape, naming TEST_DATABASE_URL", () => {
    for (const url of [
      "postgresql://ticketarena@localhost:55432/runbook_db?password=%zz",
      "postgresql://ticketarena@localhost:55432/runbook_db?%zz=x",
      "postgresql://ticketarena:%zz@localhost:55432/runbook_db",
    ]) {
      expect(() => psqlInvocation(url, () => true)).toThrow(
        /TEST_DATABASE_URL has a malformed percent-escape/,
      );
    }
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
    const runbooks = procedure.indexOf("restore-invalidate-reset-tokens.sql");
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
