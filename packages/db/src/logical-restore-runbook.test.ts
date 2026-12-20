import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { setupTestDatabase } from "@ticketarena/test-infra";
import pg from "pg";
import { parse } from "pg-connection-string";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPrismaClient } from "./index";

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

function isComposeEndpoint(host: string, port: string): boolean {
  return COMPOSE_HOSTS.has(host) && port === COMPOSE_POSTGRES_PORT;
}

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
  // Where the URL leaves out the host, port or user, pg fills them in from PGHOST, PGPORT, PGUSER
  // and its own defaults when the fixture's client is built. The helper drops those variables for
  // psql, so it writes the values pg's client settles on, read from an unconnected client, never a
  // guess of its own that could send the mutating SQL to another server.
  const effective = new pg.Client({ connectionString: url });
  // psqlUrl writes host and user into the URL's authority, where a socket directory is not a host
  // and an empty user leaves libpq to pick its own; either could reach another server or role.
  if (effective.host.startsWith("/")) {
    throw new Error(
      `TEST_DATABASE_URL names a Unix socket (${effective.host}); the runbook tests need a TCP host and port`,
    );
  }
  const user = effective.user ?? "";
  if (user === "") {
    throw new Error(
      "TEST_DATABASE_URL names no user, and pg found none in PGUSER or the OS user; give one in the URL",
    );
  }
  return {
    host: effective.host,
    port: String(effective.port),
    user,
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
 * local psql. libpq reads a connection setting from a `PG*` variable wherever the URL leaves it
 * out (`PGHOSTADDR`, `PGSERVICE`, `PGOPTIONS`, …), so every inherited one is dropped and the target
 * comes from the URL alone. With no password the inherited `PGPASSWORD` and `PGPASSFILE` stay, as
 * `pg` then falls back to them too.
 */
function psqlInvocation(
  url: string,
  localPsqlAvailable: () => boolean,
  inherited: Env = process.env,
): PsqlInvocation {
  const { host, port, user, database, password } = pgTarget(url);
  const keptLibpq = password === "" ? ["PGPASSWORD", "PGPASSFILE"] : [];
  /** Drops every inherited `PG*` variable, the TLS ones (`PGSSLMODE`, `PGSSLROOTCERT`, …) too; test-only. */
  const kept = Object.fromEntries(
    Object.entries(inherited).filter(
      ([name]) => !/^PG/i.test(name) || keptLibpq.includes(name.toUpperCase()),
    ),
  );
  const env = password === "" ? kept : { ...kept, PGPASSWORD: password };
  const query = keptQuery(new URL(url).search);
  const psqlArgs = [...PSQL_FLAGS, "-f", "-"];
  if (isComposeEndpoint(host, port)) {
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

  it("leaves the inherited PGPASSWORD and PGPASSFILE alone when the URL has no password, and drops every other PG variable", () => {
    for (const url of [
      "postgresql://ticketarena@localhost:55432/runbook_db",
      "postgresql://ticketarena@db.example.test:6543/runbook_db",
    ]) {
      const withInherited = psqlInvocation(url, () => true, {
        PGPASSWORD: "inherited-test-pw",
        PGPASSFILE: "/tmp/pgpass",
        PGHOST: "elsewhere.example.test",
        PgService: "elsewhere",
        OTHER: "kept",
      });
      expect(withInherited.env).toEqual({
        PGPASSWORD: "inherited-test-pw",
        PGPASSFILE: "/tmp/pgpass",
        OTHER: "kept",
      });
      const without = psqlInvocation(url, () => true, { OTHER: "kept" });
      expect(without.env).toEqual({ OTHER: "kept" });
    }
    const withPassword = psqlInvocation(
      "postgresql://ticketarena:url-test-pw@db.example.test:6543/runbook_db",
      () => true,
      { PGPASSFILE: "/tmp/pgpass", PGHOSTADDR: "192.0.2.1", OTHER: "kept" },
    );
    expect(withPassword.env).toEqual({ PGPASSWORD: "url-test-pw", OTHER: "kept" });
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

  it("runs a local psql on the URL's database even when the parent environment points libpq elsewhere", () => {
    const misleading = {
      PGHOSTADDR: "192.0.2.1",
      PGSERVICE: "runbook-wrong-service",
      PGDATABASE: "runbook_wrong_database",
      PGHOST: "runbook-wrong-host.invalid",
      PGPORT: "6543",
      PGUSER: "runbook_wrong_user",
      PGOPTIONS: "-c search_path=runbook_wrong",
      PGTARGETSESSIONATTRS: "standby",
    };
    const fixture = pgTarget(database.url);
    const onCompose = isComposeEndpoint(fixture.host, fixture.port);
    // What each path proves. On the compose endpoint (CI), localhost:5432 inside the container is
    // the fixture's server but not the compose endpoint, so the helper takes its local-psql path,
    // and that psql runs in the container with exactly the libpq variables the helper hands it,
    // passed by name so no value lands in docker's argv: this proves the helper's filtering (none of
    // the misleading variables reaches psql, and the URL alone still reaches the fixture's
    // database). With a local psql on PATH (any other endpoint) it runs on this machine, as
    // configured, and also proves libpq precedence there: the URL the helper builds decides the
    // target on the libpq the operator's own psql uses.
    const target = new URL(database.url);
    if (onCompose) {
      target.port = "5432";
    }
    const invocation = psqlInvocation(
      target.toString(),
      onCompose ? () => true : localPsqlAvailable,
      {
        ...process.env,
        ...misleading,
      },
    );
    expect(invocation.command).toBe("psql");
    const libpqVariables = Object.keys(invocation.env).filter((name) => /^PG/i.test(name));
    const run = onCompose
      ? spawnSync(
          "docker",
          [
            "compose",
            "-f",
            resolve(repoRoot, "docker-compose.yml"),
            "exec",
            "-T",
            ...libpqVariables.flatMap((name) => ["-e", name]),
            "postgres",
            invocation.command,
            ...invocation.args,
          ],
          { input: "SELECT current_database();", encoding: "utf8", env: invocation.env },
        )
      : spawnSync(invocation.command, invocation.args, {
          input: "SELECT current_database();",
          encoding: "utf8",
          env: invocation.env,
        });

    expect(run.error).toBeUndefined();
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(fixture.database);
    for (const name of libpqVariables) {
      expect(["PGPASSWORD", "PGPASSFILE"]).toContain(name);
    }
  });

  it("targets the host, port, user and database pg uses when the URL leaves them to PGHOST, PGPORT and PGUSER", () => {
    vi.stubEnv("PGHOST", "db.example.test");
    vi.stubEnv("PGPORT", "6543");
    vi.stubEnv("PGUSER", "ticketarena");
    try {
      const invocation = psqlInvocation("postgresql:///runbook_db", () => true, {});
      expect(invocation.command).toBe("psql");
      expect(invocation.args[0]).toBe("postgresql://ticketarena@db.example.test:6543/runbook_db");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("runs the runbook psql on the fixture's database when TEST_DATABASE_URL omits the port and PGPORT supplies it", async () => {
    const fixture = new URL(database.url);
    // The port the fixture's pg client settled on (the URL's, a query `port`, an inherited PGPORT
    // or pg's default), never the URL's alone, which is empty when the fixture's URL has none.
    const resolvedPort = String(new pg.Client({ connectionString: database.url }).port);
    const withoutPort = new URL(database.url);
    withoutPort.port = "";
    // A query `port` would also supply it; dropped, so the PGPORT fallback runs in every setup.
    withoutPort.search = withoutPort.search
      .replace(/^\?/, "")
      .split("&")
      .filter((raw) => raw !== "" && new URLSearchParams(raw).keys().next().value !== "port")
      .join("&");
    vi.stubEnv("PGPORT", resolvedPort);
    try {
      // The fixture's own pg client, given the port-less URL, reaches the fixture's server.
      const db = new pg.Client({ connectionString: withoutPort.toString() });
      await db.connect();
      await db.end();

      const run = psqlRunbook(withoutPort.toString(), "SELECT current_database();");

      expect(run.error).toBeUndefined();
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(run.stdout).toContain(fixture.pathname.slice(1));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses a URL whose host is a Unix socket directory, naming the reason", () => {
    expect(() =>
      psqlInvocation(
        "postgresql://ticketarena@localhost:5432/runbook_db?host=/var/run/postgresql",
        () => true,
        {},
      ),
    ).toThrow(/TEST_DATABASE_URL names a Unix socket \(\/var\/run\/postgresql\)/);
  });

  it("refuses a URL for which pg settles on no user, naming the reason", () => {
    // pg falls back to PGUSER, then to the OS user it read when it loaded; both stand empty here.
    const osUser = pg.defaults.user;
    vi.stubEnv("PGUSER", "");
    pg.defaults.user = "";
    try {
      expect(() =>
        psqlInvocation("postgresql://db.example.test:6543/runbook_db", () => true, {}),
      ).toThrow(/TEST_DATABASE_URL names no user, and pg found none in PGUSER or the OS user/);
    } finally {
      pg.defaults.user = osUser;
      vi.unstubAllEnvs();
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

// Ticket 88 ships no point-in-time restore procedure for the identity database: every doc that
// describes the restore runbooks says so in the same words and links ticket 94, which owns it, and
// none of them carries the draft procedure's steps. The logical restore, which is supported, takes
// the apps off the database with commands kept in one place, deployment.md; the other docs link it.
const RECOVERY_DOC = "docs/messaging/consumer-recovery.md";
const DEPLOYMENT_DOC = "docs/operations/deployment.md";
const LEARNING_NOTE = "docs/learning/88-password-reset-change-and-sign-out-everywhere.md";
const PITR_UNSUPPORTED =
  "Point-in-time restore of the identity database is not supported until ticket 94 is closed; do not start one";
const TICKET_94 = "../../issues/94-point-in-time-restore-recovery-for-every-consumer.md";
/** Steps of the PITR draft that now lives in ticket 94; no doc but deployment.md may carry them. */
const PROCEDURE_MARKERS = [
  "nats stream info",
  "vercel pull",
  "vercel env rm",
  "\\copy",
  "consumer:recover --consumer identity-password-reset-request",
  "password write committing",
  "outbox:republish --service identity",
];
/** Commands of the logical restore's app shutdown that only deployment.md's subsection carries. */
const LOGICAL_RESTORE_ONLY_MARKERS = ["gh workflow disable", "read -rs WORKER_URL"];
/**
 * Worker stops that belong to the operations docs: deployment.md and consumer-recovery.md both stop
 * the worker's machine for a recovery, and consumer-recovery.md keeps its `--ignore-ack-floor`
 * replay; the restore runbooks' other docs link them instead.
 */
const WORKER_STOP_MARKERS = ["fly machine stop", "--ignore-ack-floor"];
/** Scaling the worker to zero destroys its one machine, so no doc stops it that way. */
const SCALE_TO_ZERO_MARKERS = ["fly scale count 0"];
const STOP_MARKERS = [
  ...LOGICAL_RESTORE_ONLY_MARKERS,
  ...WORKER_STOP_MARKERS,
  ...SCALE_TO_ZERO_MARKERS,
];
const LOGICAL_RESTORE_SHUTDOWN =
  "../operations/deployment.md#taking-the-apps-off-the-database-for-a-logical-restore";
const PASSWORD_TO_PSQL = "../operations/deployment.md#passing-the-database-password-to-psql";
/** What must hold for a doc: the statement in English (none for the Hungarian note), and markers. */
const PITR_CHECKS: ReadonlyArray<{
  doc: string;
  statement: boolean;
  forbidden: readonly string[];
}> = [
  { doc: DOCS[0] ?? "", statement: true, forbidden: [...PROCEDURE_MARKERS, ...STOP_MARKERS] },
  { doc: DOCS[1] ?? "", statement: true, forbidden: [...PROCEDURE_MARKERS, ...STOP_MARKERS] },
  {
    doc: RECOVERY_DOC,
    statement: true,
    forbidden: [
      ...PROCEDURE_MARKERS,
      ...LOGICAL_RESTORE_ONLY_MARKERS,
      ...SCALE_TO_ZERO_MARKERS,
      "fly scale count 1",
    ],
  },
  { doc: LEARNING_NOTE, statement: false, forbidden: [...PROCEDURE_MARKERS, ...STOP_MARKERS] },
  {
    doc: DEPLOYMENT_DOC,
    statement: true,
    forbidden: ["password write committing", ...SCALE_TO_ZERO_MARKERS],
  },
];

function docText(doc: string): string {
  return readFileSync(resolve(repoRoot, doc), "utf8").replace(/\s+/g, " ");
}

describe("the point-in-time restore of the identity database", () => {
  it("is stated unsupported until ticket 94 in every doc that mentioned it, with no procedure steps left", () => {
    expect(existsSync(resolve(repoRoot, "issues", TICKET_94.replace("../../issues/", "")))).toBe(
      true,
    );
    for (const { doc, statement, forbidden } of PITR_CHECKS) {
      const text = docText(doc);
      if (statement) {
        expect(text, doc).toContain(PITR_UNSUPPORTED);
      }
      expect(text, doc).toContain(`(${TICKET_94})`);
      for (const marker of forbidden) {
        expect(text, `${doc}: ${marker}`).not.toContain(marker);
      }
    }
  });

  it("leaves the logical restore's app shutdown and bring-back in deployment.md alone, linked from its steps", () => {
    const deployment = docText(DEPLOYMENT_DOC);
    for (const step of [
      "### Taking the apps off the database for a logical restore",
      "gh workflow disable Deploy",
      "git worktree add ../ticketarena-production-web <commit>",
      "vercel env rm DATABASE_URL production --yes",
      "vercel env add DATABASE_URL production",
      "gh workflow enable Deploy",
      "rm -rf ../ticketarena-production-web/.vercel && git worktree remove ../ticketarena-production-web",
      "git -C ../ticketarena-production-web status",
      "Earlier deployments keep their own `DATABASE_URL`",
      "Skew Protection",
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '<role>' AND pid <> pg_backend_pid();",
      "SELECT count(*) FROM pg_stat_activity WHERE usename = '<role>' AND pid <> pg_backend_pid();",
      "read -rs OLD_PGPASSWORD",
      `PGPASSWORD="$OLD_PGPASSWORD" psql "<password-free direct URL>" -X -c 'SELECT 1'`,
      `PGPASSWORD="$OLD_PGPASSWORD" psql "<password-free pooled URL>" -X -c 'SELECT 1'`,
      'at any step of "Take the apps off" (a failed `vercel build` or deploy included)',
      "Not verified on a real deployment",
    ]) {
      expect(deployment, step).toContain(step);
    }
  });

  it("takes the dump only once every app writer is proven stopped: each app role rotated, the old password refused, no other session left", () => {
    const deployment = docText(DEPLOYMENT_DOC);
    for (const step of [
      "4. Prove that every app writer has stopped. Mandatory:",
      "the web app's pooled `DATABASE_URL`, the worker's direct `DATABASE_URL` and the deploy workflow's `DATABASE_URL_UNPOOLED`",
      "If they name different roles, do 1 and 3 to 6 below for each of them, 2 once, after all the resets,",
      "Reset the role's password (Neon console → Roles → Reset password).",
      "Each psql must fail with a password authentication error.",
      "Take the dump only when, for every role, the compute has restarted after its password reset, the old password is refused on the direct and on the pooled endpoint, and the count of 6 returns 0.",
      "If any of these checks cannot be shown, do not take the dump: stop here and follow **If you stop** below.",
      "A write through such a deployment after the dump would land on the old cluster and be lost; step 4 is what proves none can happen",
      "SELECT usename, count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() GROUP BY usename;",
      "Every role in the result other than the operator's must be one of the app roles that 1 to 6 cover, or have a written explanation of why it cannot write to the database; otherwise stop here",
      "A Vercel Preview or Development scope `DATABASE_URL` that points at this database is a writer too.",
      "Read the role of each URL from the Neon console's connection details or from the setup record; Fly and GitHub secrets cannot be read back.",
      "Run all of step 4 before opening any other session for the dump: 2 ends every session of the compute, and 5 also ends the operator's other sessions of the same role.",
      "When `pg_dump` finishes, run the count of 6 again: it must still return 0. If it does not, run the `pid, application_name, client_addr` query above, treat the dump as invalid and repeat step 4",
      "If removing it failed, you stopped at step 3, before step 4 could reset a password: the current deployment still has its `DATABASE_URL` and nothing is needed;",
    ]) {
      expect(deployment, step).toContain(step);
    }
    for (const stale of [
      "Recommended: rotate",
      "with its new password if you rotated it",
      "only if the password was rotated",
      "nothing is needed unless step 4 reset the password",
      "do 1 to 4 below for each of them",
      "If either check cannot be shown",
      "the old password is refused and this returns 0",
    ]) {
      expect(deployment, stale).not.toContain(stale);
    }
  });

  it("stops and starts the worker's one machine, never scaling it to zero, and gives it a URL that authenticates before it starts", () => {
    const deployment = docText(DEPLOYMENT_DOC);
    const section = deployment.slice(
      deployment.indexOf("### Taking the apps off the database for a logical restore"),
      deployment.indexOf("#### Passing the database password to psql"),
    );
    for (const step of [
      "fly machine list --app ticketarena-worker --json",
      "fly machine stop <machine id> --app ticketarena-worker",
      "fly machine start <machine id> --app ticketarena-worker",
      "fly machine status <machine id> --app ticketarena-worker",
      "(https://fly.io/docs/launch/scale-count/#scale-to-zero-and-back-up)",
      "fly secrets import --stage --app ticketarena-worker",
      "fly secrets deploy --app ticketarena-worker",
      "`worker listening`",
      "`password authentication failed`",
      "the old cluster's direct URL with the password step 4 set",
      "read -rs WORKER_URL",
      "(the same `read -rs WORKER_URL` and `printf` form)",
    ]) {
      expect(section, step).toContain(step);
    }
    // A URL with its password is never typed into a prompt that echoes it.
    expect(section).not.toContain("type it, then Enter and Ctrl-D");
    expect(section).not.toContain("(prompts for the new direct URL)");
    expect(section).not.toContain("fly scale count 0");
    expect(section).not.toContain("fly scale count 1");
    expect(section).not.toContain("DATABASE_URL` is unchanged");
    for (const doc of [...DOCS, LEARNING_NOTE]) {
      expect(docText(doc), doc).toContain(`(${LOGICAL_RESTORE_SHUTDOWN})`);
    }
  });

  it("stops the worker's machine for a consumer recovery too, never scaling it to zero", () => {
    for (const doc of [DEPLOYMENT_DOC, RECOVERY_DOC]) {
      const text = docText(doc);
      for (const step of [
        "fly machine list --app ticketarena-worker --json",
        "fly machine stop <machine id> --app ticketarena-worker",
        "fly machine start <machine id> --app ticketarena-worker",
        "scaling to zero destroys the machine, and scaling back up has none left to clone",
      ]) {
        expect(text, `${doc}: ${step}`).toContain(step);
      }
      expect(text, doc).not.toContain("fly scale count 0");
      expect(text, doc).not.toContain("scale it back to 1");
    }
  });

  it("keeps the database password out of psql's argv, in deployment.md and linked from the runbooks' docs", () => {
    const deployment = docText(DEPLOYMENT_DOC);
    for (const step of [
      "#### Passing the database password to psql",
      "**password-free** `DATABASE_URL`",
      "shows in `ps`",
      "read -rs PGPASSWORD && export PGPASSWORD",
      "unset PGPASSWORD",
    ]) {
      expect(deployment, step).toContain(step);
    }
    for (const doc of [...DOCS, RECOVERY_DOC]) {
      expect(docText(doc), doc).toContain(`(${PASSWORD_TO_PSQL})`);
    }
  });
});

// The logical restore gives each app its URL back through a secret update, then restarts, deploys or
// unfreezes. The update's failure must stop that next step, so each documented block is run as
// written in bash, with the CLIs replaced by stubs that record their calls and fail on demand.
const LOGICAL_RESTORE_HEADING = "### Taking the apps off the database for a logical restore";
const PASSWORD_HEADING = "#### Passing the database password to psql";
const SECRET_URL = "postgresql://app:s3cret@new-cluster.example.test/ticketarena";

function logicalRestoreSection(): string {
  const raw = readFileSync(resolve(repoRoot, DEPLOYMENT_DOC), "utf8");
  return raw.slice(raw.indexOf(LOGICAL_RESTORE_HEADING), raw.indexOf(PASSWORD_HEADING));
}

/** The subsection's one fenced bash block that runs `command`, without its fences. */
function bashBlockWith(command: string): string {
  const blocks = [...logicalRestoreSection().matchAll(/```bash\n([\s\S]*?)```/g)].map(
    (match) => match[1] ?? "",
  );
  const found = blocks.filter((block) => block.includes(command));
  expect(found, command).toHaveLength(1);
  return found[0] ?? "";
}

/** The CLIs a documented block may call; each also gets a failing executable on the guard PATH. */
const GUARDED_CLIS = ["fly", "vercel", "gh", "psql"] as const;

/**
 * The first executable `bash` file in the `searchPath` entries, as an absolute path. Resolved in
 * this process because the block's own PATH is narrowed to the CLI stubs, on which spawnSync would
 * look a bare `bash` up and find none.
 */
function findBashOnPath(searchPath: string): string {
  // A relative entry would resolve against this process's cwd, not a fixed place, so it is skipped.
  const entries = searchPath.split(delimiter).filter((entry) => isAbsolute(entry));
  for (const entry of entries) {
    const candidate = join(entry, "bash");
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Not there or not executable: try the next entry.
    }
  }
  throw new Error(
    `no executable bash found on PATH (searched ${entries.join(", ") || "no absolute entry"}): the documented blocks need bash`,
  );
}

/**
 * The bash the blocks run in, always an absolute path. On Windows `bash` on PATH may be WSL's,
 * which neither forwards the environment nor reads Windows paths, so Git Bash is resolved
 * explicitly there.
 */
function resolveBash(): string {
  if (process.platform !== "win32") {
    return findBashOnPath(process.env["PATH"] ?? "");
  }
  const candidates: string[] = [];
  const execPath = spawnSync("git", ["--exec-path"], { encoding: "utf8" });
  if (execPath.status === 0) {
    // `git --exec-path` is <git root>/mingw64/libexec/git-core.
    const gitRoot = resolve(execPath.stdout.trim(), "../../..");
    candidates.push(resolve(gitRoot, "usr/bin/bash.exe"), resolve(gitRoot, "bin/bash.exe"));
  }
  candidates.push(
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "C:\\Program Files\\Git\\bin\\bash.exe",
  );
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) {
    throw new Error(
      `no Git Bash found (tried ${candidates.join(", ")}): the documented blocks need Git for Windows' bash, not WSL's`,
    );
  }
  return found;
}

const BASH = resolveBash();

/**
 * Runs `script` in bash with a minimal environment: PATH is only a temp directory holding failing
 * `fly`, `vercel`, `gh` and `psql` executables that append to a marker file, and nothing else is
 * inherited (no BASH_ENV, no tokens). A block that ever bypassed the function stubs would leave
 * its call in `marker` instead of reaching a real CLI.
 */
function runGuardedBash(script: string, input: string) {
  const dir = mkdtempSync(join(tmpdir(), "runbook-bash-"));
  try {
    const marker = join(dir, "real-cli-called").replaceAll("\\", "/");
    for (const cli of GUARDED_CLIS) {
      const path = join(dir, cli);
      writeFileSync(path, `#!/bin/sh\necho "${cli} $*" >> '${marker}'\nexit 97\n`);
      chmodSync(path, 0o755);
    }
    const scriptPath = join(dir, "block.sh");
    writeFileSync(scriptPath, script);
    const run = spawnSync(BASH, [scriptPath.replaceAll("\\", "/")], {
      input,
      encoding: "utf8",
      env: { PATH: dir },
    });
    return { ...run, marker: existsSync(marker) ? readFileSync(marker, "utf8") : "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Runs a documented block in bash with `fly`, `vercel`, `gh`, `psql` and `cd` stubbed as functions:
 * each call is printed as `CALL <command> <args> <stdin>`, and a call starting with `fail` exits 7.
 * `failPrintf` makes the builtin `printf` fail instead, which only `set -o pipefail` turns into the
 * pipeline's status. `pastNoReturn` is what the operator writes over step 1's `<no or yes>`
 * placeholder (default `no`, its first run); `null` leaves the placeholder as documented. Every
 * setting is written into the script, since no environment is passed on.
 */
function runSecretBlock(
  block: string,
  options: {
    fail?: string;
    failPrintf?: boolean;
    input?: string;
    pastNoReturn?: string | null;
  } = {},
) {
  const fail = (options.fail ?? "").replaceAll("'", "'\\''");
  const stubs = [
    `FAIL='${fail}'`,
    // `read -d ''` takes all of stdin without an external `cat`, which the guard PATH lacks.
    `stub() { local input=""; IFS= read -r -d '' input; while [[ $input == *$'\\n' ]]; do input=\${input%$'\\n'}; done; echo "CALL $* <$input>"; case "$*" in "$FAIL"*) [ -n "$FAIL" ] && return 7;; esac; return 0; }`,
    ...GUARDED_CLIS.map((cli) => `${cli}() { stub ${cli} "$@"; }`),
    'cd() { echo "CALL cd $*"; }',
    options.failPrintf === true ? "printf() { return 5; }" : "",
  ].join("\n");
  const pastNoReturn = options.pastNoReturn === undefined ? "no" : options.pastNoReturn;
  const filled = block.replaceAll("<machine id>", "m1");
  const withRun = pastNoReturn === null ? filled : filled.replaceAll(PLACEHOLDER, pastNoReturn);
  const script = `${stubs}\n${withRun}\necho "AFTER rc=$? urls=\${WORKER_URL-unset},\${WEB_URL-unset},\${DEPLOY_URL-unset}"\n`;
  const run = runGuardedBash(script, options.input ?? `${SECRET_URL}\n`);
  expect(run.marker, "a block reached a real CLI past its stub").toBe("");
  return run;
}

function calls(stdout: string): string[] {
  return stdout.split("\n").filter((line) => line.startsWith("CALL "));
}

/** Step 1's placeholder for whether its first `fly secrets deploy` with the new URL has run. */
const PLACEHOLDER = "<no, yes or back>";
/** Printed only on step 1's first run, when its update fails before that deploy: back to the old one. */
const GO_BACK = "stop and follow If you stop";
/** Printed by a block that fails past that deploy, the point of no return: forward only. */
const RE_RUN = "fix and re-run this step on the new database";
/** Printed by step 1 run from "If you stop" (`back`): only the old cluster, never the new one. */
const OLD_CLUSTER = "fix and re-run this block with the old cluster's URL";
/** Printed by steps 2 and 3, which run toward either cluster; the prose names the target. */
const NEUTRAL = "fix and re-run this step";

/** Step 1's positive check: a session of the worker's role carrying this run's name, on this database. */
const WORKER_SESSION_QUERY =
  "SELECT pid, application_name, client_addr FROM pg_stat_activity WHERE usename = '<role>' AND datname = current_database() AND application_name = '<worker application_name>' AND pid <> pg_backend_pid();";

describe("the worker's session check after its start", () => {
  const RUN_NAME = "ticketarena-worker-20270106T101500Z";
  /** A second database the fixture owns, standing for a database the worker was not given. */
  const other = setupTestDatabase();

  /**
   * The worker's URL as step 1 has the operator type it: the name appended to the URL as typed,
   * after `&` when it already has a query, after `?` otherwise.
   */
  function workerUrl(base: string, name: string): string {
    return `${base}${base.includes("?") ? "&" : "?"}application_name=${name}`;
  }

  /** Step 1's documented query, or the same without its database filter, run as the operator. */
  async function workerSessions(name: string, query: string = WORKER_SESSION_QUERY) {
    const { rows } = await client.query<{ current_user: string }>("SELECT current_user");
    const role = rows[0]?.current_user ?? "";
    const sql = query.replace("'<role>'", "$1").replace("'<worker application_name>'", "$2");
    return (await client.query<{ application_name: string }>(sql, [role, name])).rows;
  }

  async function ownName(url: string): Promise<string[]> {
    // Built exactly as apps/worker/src/main.ts builds it: the pg driver, the URL as given.
    const worker = createPrismaClient({ connectionString: url, driver: "pg" });
    try {
      const own = await worker.$queryRaw<{ application_name: string }[]>`
        SELECT application_name FROM pg_stat_activity WHERE pid = pg_backend_pid()`;
      return own.map((row) => row.application_name);
    } finally {
      await worker.$disconnect();
    }
  }

  it("finds the worker by the application_name on its URL, which reaches Postgres through the worker's own client", async () => {
    const worker = createPrismaClient({
      connectionString: workerUrl(database.url, RUN_NAME),
      driver: "pg",
    });
    try {
      const own = await worker.$queryRaw<{ application_name: string }[]>`
        SELECT application_name FROM pg_stat_activity WHERE pid = pg_backend_pid()`;
      expect(own.map((row) => row.application_name)).toEqual([RUN_NAME]);

      expect((await workerSessions(RUN_NAME)).length).toBeGreaterThanOrEqual(1);
    } finally {
      await worker.$disconnect();
    }
  });

  it("appends the name after & when the URL already has a query, and it still reaches Postgres", async () => {
    const base = `${database.url}?sslmode=disable`;
    const url = workerUrl(base, RUN_NAME);
    expect(url).toBe(`${database.url}?sslmode=disable&application_name=${RUN_NAME}`);

    expect(await ownName(url)).toEqual([RUN_NAME]);
  });

  it("finds no row for a leftover with an earlier run's name or none, nor for the named worker on another database", async () => {
    // This run's name; the leftover carries the earlier run's, as the doc warns.
    const name = "ticketarena-worker-20270106T101600Z";
    const leftover = new pg.Client({ connectionString: workerUrl(database.url, RUN_NAME) });
    const unnamed = new pg.Client({ connectionString: database.url, application_name: "" });
    const elsewhere = createPrismaClient({
      connectionString: workerUrl(other.url, name),
      driver: "pg",
    });
    await leftover.connect();
    await unnamed.connect();
    try {
      await elsewhere.$queryRaw`SELECT 1`;
      const unnamedOwn = await unnamed.query<{ application_name: string }>(
        "SELECT application_name FROM pg_stat_activity WHERE pid = pg_backend_pid()",
      );
      expect(unnamedOwn.rows).toEqual([{ application_name: "" }]);

      const databaseFilter = " AND datname = current_database()";
      expect(WORKER_SESSION_QUERY).toContain(databaseFilter);
      const anyDatabase = WORKER_SESSION_QUERY.replace(databaseFilter, "");
      // The positive control: the named session elsewhere is live, so only the filter hides it.
      expect((await workerSessions(name, anyDatabase)).length).toBeGreaterThanOrEqual(1);

      expect(await workerSessions(name)).toEqual([]);
    } finally {
      await leftover.end();
      await unnamed.end();
      await elsewhere.$disconnect();
    }
  });
});

/** The unfinished statuses the deploy-freeze check queries one by one. */
const UNFINISHED_STATUSES = [
  "queued",
  "in_progress",
  "waiting",
  "requested",
  "pending",
  "action_required",
] as const;
const DEPLOY_RUN_QUERY = "gh run list --workflow Deploy --all";

/**
 * Runs the deploy-freeze check as documented, with `gh` stubbed: each call goes to stderr as
 * `CALL gh <args>`, and the stub answers the count `answers` gives for the call's `--status`
 * (default `0`), or fails with exit 7 for `fail`.
 */
function runDeployRunCheck(answers: Partial<Record<string, string>> = {}) {
  const cases = Object.entries(answers)
    .map(([status, answer]) =>
      answer === "fail"
        ? `*"--status ${status} "*) return 7 ;;`
        : `*"--status ${status} "*) echo '${answer ?? ""}' ;;`,
    )
    .join(" ");
  const stub = `gh() { echo "CALL gh $*" >&2; case "$*" in ${cases} *) echo 0 ;; esac; }`;
  const script = `${stub}\n${bashBlockWith(DEPLOY_RUN_QUERY)}\necho "AFTER rc=$?"\n`;
  const run = runGuardedBash(script, "");
  expect(run.marker, "the check reached a real CLI past its stub").toBe("");
  return { ...run, calls: run.stderr.split("\n").filter((line) => line.startsWith("CALL ")) };
}

describe("the logical restore's deploy freeze", () => {
  const callFor = (status: string) =>
    `CALL ${DEPLOY_RUN_QUERY} --status ${status} --limit 100 --json databaseId --jq length`;

  it("queries every unfinished status, disabled workflow included, and exits 0 when none has a run", () => {
    const run = runDeployRunCheck();

    expect(run.error).toBeUndefined();
    expect(run.calls).toEqual(UNFINISHED_STATUSES.map(callFor));
    expect(run.stdout).toContain("no unfinished Deploy run");
    expect(run.stdout).toContain("AFTER rc=0");
  });

  for (const status of UNFINISHED_STATUSES) {
    it(`exits non-zero and says to wait when a run is ${status}`, () => {
      const run = runDeployRunCheck({ [status]: "1" });

      expect(run.error).toBeUndefined();
      expect(run.stdout).not.toContain("no unfinished Deploy run");
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(`1 Deploy run(s) ${status}: wait`);
      expect(run.calls.at(-1)).toBe(callFor(status));
    });
  }

  it("stops the restore when the query fails", () => {
    const run = runDeployRunCheck({ in_progress: "fail" });

    expect(run.error).toBeUndefined();
    expect(run.stdout).not.toContain("no unfinished Deploy run");
    expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    expect(run.stderr).toContain("Deploy run query failed: stop and follow If you stop");
    expect(run.calls).toEqual([callFor("queued"), callFor("in_progress")]);
  });

  for (const answer of ["", "null", "[]"]) {
    it(`stops the restore when the query answers no count (${JSON.stringify(answer)})`, () => {
      const run = runDeployRunCheck({ waiting: answer });

      expect(run.error).toBeUndefined();
      expect(run.stdout).not.toContain("no unfinished Deploy run");
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain("Deploy run query gave no count: stop and follow If you stop");
    });
  }

  it("states why the check lists disabled workflows and queries each status, and what a waiting run needs", () => {
    const section = logicalRestoreSection().replace(/\s+/g, " ");
    for (const step of [
      "1. Freeze deploys: `gh workflow disable Deploy`",
      "`gh run list` leaves a disabled workflow's runs out unless given `--all`",
      "each unfinished status is queried on its own, so no run is missed however old it is",
      "Go on only when it prints `no unfinished Deploy run` and exits 0.",
      "gh run cancel <run id>",
      "`action_required` is a run conclusion, not a status: such a run has already completed and runs nothing unless someone re-runs it, so it only blocks this check.",
      "delete it with `gh run delete <run id>`",
      "if it must be kept, write down why it cannot deploy during the restore",
    ]) {
      expect(section, step).toContain(step);
    }
    expect(section).not.toContain("gh run list --workflow Deploy --limit 5");
    expect(section).not.toContain(
      "A run that waits for an approval or a concurrency slot does not finish by itself",
    );
    const ticket94 = docText(`issues/${TICKET_94.replace("../../issues/", "")}`);
    expect(ticket94).not.toContain("gh run list --workflow Deploy --limit 5");
    expect(ticket94).toContain(
      "with the deploy-freeze block of step 1 in `docs/operations/deployment.md`",
    );
  });
});

const SECRET_UPDATES = [
  {
    name: "the worker's Fly secret",
    update: "fly secrets import --stage --app ticketarena-worker",
    stdin: `DATABASE_URL=${SECRET_URL}`,
    updateStop: GO_BACK,
    next: [
      {
        call: "fly secrets deploy --app ticketarena-worker",
        stopLine: `worker secret deploy failed: ${RE_RUN}`,
      },
      {
        call: "fly machine start m1 --app ticketarena-worker",
        stopLine: `worker start failed: ${RE_RUN}`,
      },
    ],
  },
  {
    name: "the web app's Vercel variable",
    update: "vercel env add DATABASE_URL production --force",
    stdin: SECRET_URL,
    updateStop: NEUTRAL,
    next: [
      "vercel pull --yes --environment=production",
      "vercel build --prod",
      "vercel deploy --prebuilt --prod",
    ].map((call) => ({ call, stopLine: `web deploy failed: ${NEUTRAL}` })),
  },
  {
    name: "the deploy workflow's GitHub secret",
    update: "gh secret set DATABASE_URL_UNPOOLED",
    stdin: SECRET_URL,
    updateStop: NEUTRAL,
    next: [{ call: "gh workflow enable Deploy", stopLine: `Deploy re-enable failed: ${NEUTRAL}` }],
  },
] as const;

describe("the bash the documented blocks run in", () => {
  it("is resolved to an absolute path that exists, so the guard PATH need not hold it", () => {
    expect(isAbsolute(BASH), BASH).toBe(true);
    expect(existsSync(BASH), BASH).toBe(true);
  });

  it("is found as an absolute path on a PATH that holds it, past entries that do not", () => {
    const dir = mkdtempSync(join(tmpdir(), "bash-path-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "bash"), "#!/bin/sh\n");
      chmodSync(join(bin, "bash"), 0o755);

      expect(findBashOnPath(["relative/bin", dir, bin].join(delimiter))).toBe(join(bin, "bash"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails naming the search when no bash is on the PATH", () => {
    const dir = mkdtempSync(join(tmpdir(), "bash-path-"));
    try {
      expect(() => findBashOnPath(dir)).toThrow(/no executable bash found on PATH \(searched /);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the logical restore's secret updates", () => {
  for (const { name, update, stdin, updateStop, next } of SECRET_UPDATES) {
    const nextCalls = next.map((step) => step.call);

    it(`passes ${name} on stdin, forgets it, then runs what follows in order`, () => {
      const run = runSecretBlock(bashBlockWith(update));

      expect(run.error).toBeUndefined();
      const made = calls(run.stdout).filter((line) => !line.startsWith("CALL cd "));
      expect(made).toEqual([
        `CALL ${update} <${stdin}>`,
        ...nextCalls.map((call) => `CALL ${call} <>`),
      ]);
      expect(run.stdout).toContain("AFTER rc=0 urls=unset,unset,unset");
    });

    it(`stops before anything that follows when ${name} fails, says where to go, and still forgets the URL`, () => {
      const run = runSecretBlock(bashBlockWith(update), {
        fail: update.split(" ").slice(0, 3).join(" "),
      });

      expect(run.error).toBeUndefined();
      const made = calls(run.stdout).filter((line) => !line.startsWith("CALL cd "));
      expect(made).toEqual([`CALL ${update} <${stdin}>`]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d* urls=unset,unset,unset/);
      expect(run.stderr).toContain(`secret update failed (exit 7): ${updateStop}`);
      if (updateStop === NEUTRAL) {
        expect(run.stderr).not.toContain("If you stop");
        expect(run.stderr).not.toContain("new database");
      } else {
        expect(run.stderr).not.toContain(RE_RUN);
      }
    });

    it(`stops before anything that follows when printf fails for ${name}`, () => {
      const run = runSecretBlock(bashBlockWith(update), { failPrintf: true });

      expect(run.error).toBeUndefined();
      const made = calls(run.stdout).filter((line) => !line.startsWith("CALL cd "));
      expect(made).toEqual([`CALL ${update} <>`]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d* urls=unset,unset,unset/);
    });

    for (const input of ["", "\n"]) {
      it(`runs no CLI for ${name} when it reads no URL (${JSON.stringify(input)} on stdin)`, () => {
        const run = runSecretBlock(bashBlockWith(update), { input });

        expect(run.error).toBeUndefined();
        expect(calls(run.stdout).filter((line) => !line.startsWith("CALL cd "))).toEqual([]);
        expect(run.stdout).toMatch(/AFTER rc=[1-9]\d* urls=unset,unset,unset/);
        expect(run.stderr).toContain("no URL read: stop");
      });
    }

    next.forEach(({ call: failing, stopLine }, index) => {
      it(`prints "${stopLine}" and runs nothing after it when ${failing} fails`, () => {
        const run = runSecretBlock(bashBlockWith(update), { fail: failing });

        expect(run.error).toBeUndefined();
        const made = calls(run.stdout).filter((line) => !line.startsWith("CALL cd "));
        expect(made).toEqual([
          `CALL ${update} <${stdin}>`,
          ...nextCalls.slice(0, index + 1).map((call) => `CALL ${call} <>`),
        ]);
        expect(run.stdout).toMatch(/AFTER rc=[1-9]\d* urls=unset,unset,unset/);
        expect(run.stderr).toContain(stopLine);
        // Past the worker's start nothing may send the operator back to the old cluster.
        expect(run.stderr).not.toContain("If you stop");
        // Steps 2 and 3 also run from "If you stop", so they name neither cluster.
        if (stopLine.endsWith(NEUTRAL)) {
          expect(run.stderr).not.toContain("new database");
        }
      });
    });
  }

  describe("step 1's block, which reads PAST_NO_RETURN to tell a re-run past the point of no return", () => {
    const WORKER_UPDATE = "fly secrets import --stage --app ticketarena-worker";
    const WORKER_CALLS = [
      `CALL ${WORKER_UPDATE} <DATABASE_URL=${SECRET_URL}>`,
      "CALL fly secrets deploy --app ticketarena-worker <>",
      "CALL fly machine start m1 --app ticketarena-worker <>",
    ];

    it("runs the update, the secret deploy and the start in order on a re-run", () => {
      const run = runSecretBlock(bashBlockWith(WORKER_UPDATE), { pastNoReturn: "yes" });

      expect(run.error).toBeUndefined();
      expect(calls(run.stdout)).toEqual(WORKER_CALLS);
      expect(run.stdout).toContain("AFTER rc=0 urls=unset,unset,unset");
    });

    const FAILURES = [
      { failing: WORKER_UPDATE, options: { fail: "fly secrets import" }, made: 1 },
      { failing: "printf", options: { failPrintf: true }, made: 1 },
      { failing: "fly secrets deploy", options: { fail: "fly secrets deploy" }, made: 2 },
      { failing: "fly machine start", options: { fail: "fly machine start" }, made: 3 },
    ];
    for (const { failing, options, made } of FAILURES) {
      it(`never sends the operator back to the old cluster when ${failing} fails on a re-run`, () => {
        const run = runSecretBlock(bashBlockWith(WORKER_UPDATE), {
          ...options,
          pastNoReturn: "yes",
        });

        expect(run.error).toBeUndefined();
        expect(calls(run.stdout)).toHaveLength(made);
        expect(run.stdout).toMatch(/AFTER rc=[1-9]\d* urls=unset,unset,unset/);
        expect(run.stderr).toContain(RE_RUN);
        expect(run.stderr).not.toContain("If you stop");
        expect(run.stderr).not.toContain(GO_BACK);
      });

      it(`only sends the operator to the old cluster's URL when ${failing} fails on a run from If you stop`, () => {
        const run = runSecretBlock(bashBlockWith(WORKER_UPDATE), {
          ...options,
          pastNoReturn: "back",
        });

        expect(run.error).toBeUndefined();
        expect(calls(run.stdout)).toHaveLength(made);
        expect(run.stdout).toMatch(/AFTER rc=[1-9]\d* urls=unset,unset,unset/);
        expect(run.stderr).toContain(OLD_CLUSTER);
        expect(run.stderr).not.toContain("If you stop");
        expect(run.stderr).not.toContain("new database");
      });
    }

    it("runs the update, the secret deploy and the start in order on a run from If you stop", () => {
      const run = runSecretBlock(bashBlockWith(WORKER_UPDATE), { pastNoReturn: "back" });

      expect(run.error).toBeUndefined();
      expect(calls(run.stdout)).toEqual(WORKER_CALLS);
      expect(run.stdout).toContain("AFTER rc=0 urls=unset,unset,unset");
    });

    for (const value of [null, "", "maybe", "No", "Back", "back yes"]) {
      it(`runs no CLI and reads no URL when PAST_NO_RETURN is ${value === null ? "left as the placeholder" : JSON.stringify(value)}`, () => {
        const run = runSecretBlock(bashBlockWith(WORKER_UPDATE), { pastNoReturn: value });

        expect(run.error).toBeUndefined();
        expect(calls(run.stdout)).toEqual([]);
        expect(run.stdout).toMatch(/AFTER rc=[1-9]\d* urls=unset,unset,unset/);
        expect(run.stderr).toContain("PAST_NO_RETURN is neither no, yes nor back: stop");
        expect(run.stderr).not.toContain("If you stop");
      });
    }
  });

  for (const input of ["", "\n"]) {
    it(`runs no psql for the old-password check when it reads no password (${JSON.stringify(input)} on stdin)`, () => {
      const run = runSecretBlock(bashBlockWith("read -rs OLD_PGPASSWORD"), { input });

      expect(run.error).toBeUndefined();
      expect(calls(run.stdout)).toEqual([]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain("no password read: stop");
    });
  }

  it("runs the blocks with a guard PATH on which any real CLI call is recorded and fails", () => {
    const run = runGuardedBash(
      GUARDED_CLIS.map((cli) => `command ${cli} probe || echo "${cli} refused"`).join("\n"),
      "",
    );

    expect(run.error).toBeUndefined();
    expect(run.marker.trim().split("\n")).toEqual(GUARDED_CLIS.map((cli) => `${cli} probe`));
    for (const cli of GUARDED_CLIS) {
      expect(run.stdout).toContain(`${cli} refused`);
    }
  });

  it("says any non-zero exit from a block means stop, and which way the block's message points", () => {
    const section = logicalRestoreSection().replace(/\s+/g, " ");
    for (const step of [
      "Any non-zero exit from a block means stop: do not go on to the next block, and do what the block printed. On the first run of step 1, before any `fly secrets deploy` in it has run with the new cluster's URL, that can be **If you stop**; from then on it never is.",
      `\`${GO_BACK}\` before the point of no return, \`${RE_RUN}\` after it.`,
    ]) {
      expect(section, step).toContain(step);
    }
    expect(section).not.toContain(
      "do not go on to the next block, and follow **If you stop** below.",
    );
  });

  it("marks the worker's first secret deploy with the new URL as the point of no return, after which a failed step is re-run on the new cluster", () => {
    const section = logicalRestoreSection().replace(/\s+/g, " ");
    for (const step of [
      "**The worker's first `fly secrets deploy` with the new cluster's URL is the point of no return.**",
      "It is the first command that can start the worker on the new cluster: `fly secrets deploy` on a stopped machine is expected to update it without starting it, but that is not verified, so it counts as a start.",
      "if the secret update before it fails on the first run of step 1, stop: do not start the worker, deploy the web app or re-enable Deploy, and follow **If you stop** below.",
      "`no` only on its first run, while no `fly secrets deploy` of step 1 has run with the new cluster's URL, `yes` on every run after that, and `back` only when **If you stop** runs it with the old cluster's URL.",
      "If `fly secrets deploy` or `fly machine start` failed, you are past the point of no return",
      "run the block again with the same cluster URL, a new `application_name` and `PAST_NO_RETURN='yes'`",
      "its secret update fails on the first run of step 1, before any `fly secrets deploy` in it has run with the new cluster's URL.",
      "Once a `fly secrets deploy` of step 1 has run with the new cluster's URL, even one that failed, this section no longer applies",
      "Step 1's point-of-no-return wording (its `PAST_NO_RETURN`, its database check's \"do not go back to the old cluster\") is about the new cluster and does not apply when step 1 is run from here",
      "`vercel project ls` lists that project",
      "`../ticketarena-production-web/.vercel/project.json` should name the same `projectId`",
      "the worker may already have committed to the new cluster and acknowledged messages in the shared JetStream stream",
      "going back to the old cluster would lose those results while the broker counts them as acknowledged",
      "never follow **If you stop** and never give an app the old cluster's URL",
      "**If you stop** applies only before the point of no return:",
      "Past the point of no return there is no way back to the old cluster",
      "vercel env add DATABASE_URL production --force",
      "(https://vercel.com/docs/cli/env#force)",
    ]) {
      expect(section, step).toContain(step);
    }
    for (const stale of [
      "If a secret update fails, stop: do not restart the worker, deploy the web app or re-enable Deploy, and follow **If you stop** below.",
      "If a secret update or `fly secrets deploy` in step 1 fails, stop",
      "when its secret update or `fly secrets deploy` fails",
      "worker secret deploy failed: stop and follow If you stop",
      "**The worker's start on the new cluster is the point of no return.**",
    ]) {
      expect(section, stale).not.toContain(stale);
    }
    // The boundary is stated before the blocks it governs.
    const boundary = section.indexOf(
      "**The worker's first `fly secrets deploy` with the new cluster's URL is the point of no return.**",
    );
    expect(boundary).toBeGreaterThan(-1);
    expect(boundary).toBeLessThan(section.indexOf("read -rs WORKER_URL"));
  });

  it("states the point of no return in the short summaries of the bring-back", () => {
    for (const doc of [...DOCS]) {
      expect(docText(doc), doc).toContain(
        "The worker's first `fly secrets deploy` with the new cluster's URL is the point of no return: a step that fails before it goes back to the old cluster, and one that fails after it is fixed and re-run on the new cluster, never on the old one.",
      );
    }
    const note = docText(LEARNING_NOTE);
    expect(note).toContain(
      "A visszaút határa a worker első `fly secrets deploy`-a az új cluster URL-jével",
    );
    expect(note).toContain("Csak az 1. lépés első futásán");
    expect(note).toContain("PAST_NO_RETURN");
    expect(note).toContain(RE_RUN);
    expect(note).not.toContain("A visszaút határa a worker indítása");
    expect(note).not.toContain(
      "ha a frissítés elbukik, a lépés megáll, és a „If you stop” rész jön",
    );
    expect(note).toContain("`back` mellett az újrafuttatás a régi cluster URL-jével");
    expect(note).toContain("Kétség esetén `yes` a biztonságos érték.");
    expect(note).toContain("`fly releases --app ticketarena-worker`");
  });

  it("says each update must succeed first, and keeps each block whole in a subshell", () => {
    const section = logicalRestoreSection().replace(/\s+/g, " ");
    for (const step of [
      "Paste each block whole: its parentheses make the shell read all of it before `read -rs` waits for the URL, so no later line is taken as the URL, and run it in a subshell, so neither the URL nor `set -o pipefail` stays in your shell.",
      "set -o pipefail",
    ]) {
      expect(section, step).toContain(step);
    }
    for (const stale of ["; unset WORKER_URL", "; unset WEB_URL", "; unset DEPLOY_URL"]) {
      expect(section, stale).not.toContain(stale);
    }
  });

  it("checks the worker's releases before going back from step 1, and runs step 1 from If you stop with back", () => {
    const section = logicalRestoreSection().replace(/\s+/g, " ");
    const stopStep = section.indexOf(
      "record the worker's latest release version from `fly releases --app ticketarena-worker`",
    );
    expect(stopStep).toBeGreaterThan(-1);
    expect(stopStep).toBeLessThan(section.indexOf("**Bring them back**"));
    for (const step of [
      'Before following this section from step 1 of "Bring them back", do not rely on memory: check that `fly releases --app ticketarena-worker` shows no release newer than the version recorded when the worker was stopped.',
      "(not verified)",
      "If the check shows a newer release, or cannot confirm there is none, treat it as past the point of no return",
      "`PAST_NO_RETURN='yes'`, the safe value whenever you are unsure.",
      "set `PAST_NO_RETURN='back'`, and every failure it prints is `fix and re-run this block with the old cluster's URL`.",
      "Steps 2 and 3 print only `fix and re-run this step`: here that means with the old cluster's URL",
      "with `back`, every failure it prints is `fix and re-run this block with the old cluster's URL`",
      "When unsure whether a `fly secrets deploy` of step 1 has run with the new cluster's URL, set `PAST_NO_RETURN='yes'`: it is the safe value",
    ]) {
      expect(section, step).toContain(step);
    }
    for (const stale of [
      "set `PAST_NO_RETURN='yes'`, and a failure means only fix it and run the block again with the old cluster's URL",
      'fix and re-run this step on the new database" >&2; false; }',
    ]) {
      expect(section, stale).not.toContain(stale);
    }
  });

  it("identifies the started worker by its run's own application_name on the database it was given, on a re-run too", () => {
    const section = logicalRestoreSection().replace(/\s+/g, " ");
    for (const step of [
      "Each run of the block below gives the worker its own `application_name`",
      "pick `ticketarena-worker-<UTC timestamp>` (the timestamp from `date -u +%Y%m%dT%H%M%SZ`), write it down, and append it to the URL you type as `application_name=ticketarena-worker-<UTC timestamp>`",
      "A new name on every run of the block, re-runs included",
      WORKER_SESSION_QUERY,
      "returns at least one row",
      "The operator's own sessions, for this count and for the session query after the start, must not carry the run's name: open them with a URL without it, such as your usual password-free URL",
      "which psql labels `psql`",
      "As long as your own sessions are opened with a URL without the name (as above), a leftover session (your own psql, a session of an earlier run) carries another name or none, and a worker connected to another database does not show here, so a row is the worker this run started, on this database.",
      "On a re-run whose `fly secrets deploy` failed while the machine shows `started`, the worker carries the name of the last run whose `fly secrets deploy` succeeded, not this run's: run the session query below with that name, or run the block again with a new name and `PAST_NO_RETURN='yes'`.",
      "run the block again with the same cluster URL, a new `application_name` and `PAST_NO_RETURN='yes'`",
      "If the worker's `DATABASE_URL` is left as it was (only `fly machine start`), it carries no name of this run: rely on the log and `/health` checks there.",
    ]) {
      expect(section, step).toContain(step);
    }
    const note = docText(LEARNING_NOTE);
    expect(note).toContain("egyedi `application_name`");
    expect(note).toContain("`ticketarena-worker-<UTC időbélyeg>`");
    expect(note).not.toContain("a worker nem állít `application_name`-et");
    for (const stale of [
      "The worker sets no `application_name`",
      "a session with an empty `application_name`",
      "the count after the start then needs the session query below",
      "run the block again with the same URL and",
    ]) {
      expect(section, stale).not.toContain(stale);
    }
    const limits = section.slice(section.indexOf("**Limits, stated plainly:**"));
    for (const limit of [
      "a session with this run's `application_name` on the database it was given",
      "Any process given the worker's `DATABASE_URL` carries the same name",
      "a second terminal the operator opens with the worker's named URL would match the query too",
      "That Neon's endpoint passes `application_name` on to Postgres is not verified",
    ]) {
      expect(limits, limit).toContain(limit);
    }
  });

  it("checks that the started worker reaches the database it was given, not only that its process serves /health", () => {
    const section = logicalRestoreSection().replace(/\s+/g, " ");
    for (const step of [
      "The worker's start does not wait for the database: its loops connect when they first use it, and the outbox relays start before the consumers subscribe, so they may query Postgres, and fail, before `worker listening` is logged.",
      "read from the machine's start, not from `worker listening`, and for at least 2 minutes after the start",
      "the worker logs a cause's first failure at once, then at most once every 60 s",
      "`outbox relay tick failed`",
      '`/health`\'s `outbox` field is an object (`alert`, `services`), not `"unavailable"`',
      `fly ssh console --app ticketarena-worker --command "node -e \\"fetch('http://127.0.0.1:8080/health').then((r) => r.text()).then(console.log)\\""`,
      "SELECT count(*) FROM pg_stat_activity WHERE usename = '<role>' AND datname = current_database() AND pid <> pg_backend_pid();",
      "bring the worker back before the web app, so that the web app's sessions of the same role cannot spoil the session count before the start;",
      "run only `fly machine start <machine id> --app ticketarena-worker`",
      "The session count before the start applies only when the web app is really off",
      "its sessions of the same role are expected and that count proves nothing",
    ]) {
      expect(section, step).toContain(step);
    }
    for (const stale of [
      "The worker opens no database connection",
      "for a minute after it",
      "only start the machine",
    ]) {
      expect(section, stale).not.toContain(stale);
    }
    const note = docText(LEARNING_NOTE).replace(/\s+/g, " ");
    expect(note).toContain(
      "A worker indulása nem vár az adatbázisra: a ciklusai első használatkor kapcsolódnak, és az outbox relayek a consumerek feliratkozása előtt indulnak, így a `worker listening` naplósor előtt is lekérdezhetik a Postgrest, és hibázhatnak.",
    );
    expect(note).toContain(
      "a gép indulásától kell olvasni, nem a `worker listening` sortól, és az indulás után legalább 2 percig",
    );
    expect(note).not.toContain("a `worker listening` előtt nem nyit adatbázis-kapcsolatot");
  });
});

describe("the logical restore's proof that pooled clients are gone", () => {
  it("restarts the Neon compute after the password reset, refuses the old password on both endpoints and counts sessions after the restart", () => {
    const section = logicalRestoreSection().replace(/\s+/g, " ");
    for (const step of [
      "Once every role's password is reset, restart the old cluster's compute",
      "(https://neon.com/docs/manage/roles#reset-a-password)",
      "(https://neon.com/docs/connect/connection-pooling#connection-pooling-in-transaction-mode)",
      "an idle client holds no Postgres backend at all and gets one back for its next transaction",
      "POST /projects/{project_id}/endpoints/{endpoint_id}/restart",
      "Check that the old password is refused on both endpoints, the direct host and the `-pooler` host.",
      "With the **new** password, after the restart, list every role that has a session again",
      "a count of 0 says nothing about pooled clients without the compute restart",
    ]) {
      expect(section, step).toContain(step);
    }
    // The restart comes before the old-password check and the counts, which must see its result.
    const restart = section.indexOf("restart the old cluster's compute");
    expect(restart).toBeGreaterThan(-1);
    expect(section.indexOf('psql "<password-free pooled URL>"')).toBeGreaterThan(restart);
    expect(section.indexOf("SELECT pg_terminate_backend(pid)")).toBeGreaterThan(restart);
  });

  it("states the compute restart in the short summaries of the proof", () => {
    for (const doc of [...DOCS]) {
      expect(docText(doc), doc).toContain(
        "each app role's password rotated, the Neon compute restarted so that no client that authenticated before stays connected, directly or through the pooler, the old password refused on the direct and the pooled endpoint, and no other session of it left",
      );
    }
    expect(docText(LEARNING_NOTE)).toContain("a Neon compute újraindítása");
  });
});

// The reset-token runbook, a building block run before the apps start (ADR 0033): a restore brings
// back `usedAt` and `invalidatedAt` as of the restore point, so every link still usable
// then is invalidated and its user requests a new one.
const TOKEN_RUNBOOK = "packages/db/prisma/runbooks/restore-invalidate-reset-tokens.sql";
const tokenRunbook = readFileSync(resolve(repoRoot, TOKEN_RUNBOOK), "utf8");
const TOKEN_COMMAND = `psql "$DATABASE_URL" ${PSQL_FLAGS.join(" ")} -f ${TOKEN_RUNBOOK}`;
/** The check the docs and the runbook header require before the apps start: 0. */
const USABLE_TOKENS_QUERY = `SELECT count(*) AS usable_reset_tokens FROM "identity"."password_reset_tokens" WHERE "usedAt" IS NULL AND "invalidatedAt" IS NULL AND "expiresAt" > now();`;

describe("the reset-token runbook after a restore", () => {
  it("is the SQL the docs link, run with the command and checked with the query they give", () => {
    for (const doc of [...DOCS, RECOVERY_DOC]) {
      const text = readFileSync(resolve(repoRoot, doc), "utf8");
      expect(text).toContain(`prisma/runbooks/restore-invalidate-reset-tokens.sql`);
      expect(text).toContain(TOKEN_COMMAND);
      expect(text).toContain(USABLE_TOKENS_QUERY);
    }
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

// The session runbook, run in the same step as the token runbook: a restore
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
  it("is the SQL the docs link, run with the command and checked with the query they give", () => {
    for (const doc of [...DOCS, RECOVERY_DOC]) {
      const text = readFileSync(resolve(repoRoot, doc), "utf8");
      expect(text).toContain("prisma/runbooks/restore-revoke-sessions.sql");
      expect(text).toContain(SESSION_COMMAND);
      expect(text).toContain(LIVE_SESSIONS_QUERY);
    }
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
