import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import { setupEmptyTestDatabase, setupTestDatabase } from "@ticketarena/test-infra";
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

/**
 * spawnSync with `input` on the child's stdin as a file, never a pipe. A child that exits before it
 * reads all of its input, as a block that stops at its record check does, would make spawnSync's
 * write to the closed pipe fail (EPIPE on Linux, EOF on Windows) before any assertion runs; a file
 * cannot break.
 */
function spawnWithStdin(
  command: string,
  args: readonly string[],
  input: string,
  options: Omit<SpawnSyncOptionsWithStringEncoding, "input" | "stdio">,
) {
  const dir = mkdtempSync(join(tmpdir(), "runbook-stdin-"));
  try {
    const path = join(dir, "stdin");
    writeFileSync(path, input, { mode: 0o600 });
    const fd = openSync(path, "r");
    try {
      return spawnSync(command, args, { ...options, stdio: [fd, "pipe", "pipe"] });
    } finally {
      closeSync(fd);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function localPsqlAvailable(): boolean {
  const probe = spawnSync("psql", ["--version"], { encoding: "utf8" });
  return probe.error === undefined && probe.status === 0;
}

/** Runs a runbook with the documented flags, the file on stdin. */
function psqlRunbook(url: string, sql: string = runbook) {
  const { command, args, env } = psqlInvocation(url, localPsqlAvailable);
  return spawnWithStdin(command, args, sql, { encoding: "utf8", env });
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
      ? spawnWithStdin(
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
          "SELECT current_database();",
          { encoding: "utf8", env: invocation.env },
        )
      : spawnWithStdin(invocation.command, invocation.args, "SELECT current_database();", {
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
      "with the record-bound block and `STEP='old-password'`",
      "it passes only when the old password is refused on both with a refusal for the role, Postgres's `password authentication failed for user \"<role>\"` or Neon's proxy's `password authentication failed for user '<role>'`, in English,",
      "Any other text stops the check, a localized message included; neither form is verified against a live Neon endpoint.",
      OLD_PASSWORD_COPY,
      "The check proves only that the string you type is refused, not that it is the password every writer holds.",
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
      "read -rs OLD_PGPASSWORD",
      "<password-free direct URL>",
      "<password-free pooled URL>",
      "Each psql must fail with a password authentication error.",
      "a password authentication error (SQLSTATE `28P01`)",
      "a TLS error, a missing role)",
      "Copy the old password from the apps' current `DATABASE_URL` secrets",
      "Vercel shows the web app's value unless it is marked sensitive",
    ]) {
      expect(deployment, stale).not.toContain(stale);
    }
  });

  it("records where each old password can be verified before anything is taken off, and stops there when a role has none", () => {
    const section = logicalRestoreSection().replace(/\s+/g, " ");
    const source = section.indexOf(PASSWORD_SOURCE_STEP);
    expect(source, PASSWORD_SOURCE_STEP).toBeGreaterThan(-1);
    expect(section).toContain(PASSWORD_SOURCE_WHY);
    expect(section).toContain(PASSWORD_SOURCE_STOP);
    expect(section.indexOf(PASSWORD_SOURCE_STOP)).toBeGreaterThan(source);
    // The source is recorded before the freeze, the worker stop, the secret removal and the reset.
    for (const later of [
      "1. Freeze deploys: `gh workflow disable Deploy`",
      "fly machine stop <machine id> --app ticketarena-worker",
      "vercel env rm DATABASE_URL production --yes",
      "1. Reset the role's password",
    ]) {
      expect(section.indexOf(later), later).toBeGreaterThan(section.indexOf(PASSWORD_SOURCE_STOP));
    }
    // Step 4.3 copies the old password from that source, after the reset.
    expect(section.indexOf(OLD_PASSWORD_COPY)).toBeGreaterThan(
      section.indexOf("1. Reset the role's password"),
    );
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
const GUARDED_CLIS = ["fly", "vercel", "gh", "psql", "pg_dump", "pg_restore"] as const;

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
 * A host path as Git Bash names it (`C:\x\y` → `/c/x/y`): the record-bound block takes only a
 * `DUMP_FILE` starting with `/`. Unchanged on Linux.
 */
function bashPath(path: string): string {
  return path
    .replaceAll("\\", "/")
    .replace(/^([A-Za-z]):\//, (_, drive: string) => `/${drive.toLowerCase()}/`);
}

/**
 * Runs `script` in bash with a minimal environment: PATH is only a temp directory holding failing
 * `fly`, `vercel`, `gh` and `psql` executables that append to a marker file, plus the scripts in
 * `executables` by name, and nothing else is inherited (no BASH_ENV, no tokens). A block that ever bypassed the function stubs would leave
 * its call in `marker` instead of reaching a real CLI.
 */
function runGuardedBash(
  script: string,
  input: string,
  cwd?: string,
  executables: Readonly<Record<string, string>> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "runbook-bash-"));
  try {
    const marker = join(dir, "real-cli-called").replaceAll("\\", "/");
    for (const cli of GUARDED_CLIS) {
      const path = join(dir, cli);
      writeFileSync(path, `#!/bin/sh\necho "${cli} $*" >> '${marker}'\nexit 97\n`);
      chmodSync(path, 0o755);
    }
    for (const [name, content] of Object.entries(executables)) {
      const path = join(dir, name);
      writeFileSync(path, content);
      chmodSync(path, 0o755);
    }
    const scriptPath = join(dir, "block.sh");
    writeFileSync(scriptPath, script);
    const run = spawnWithStdin(BASH, [scriptPath.replaceAll("\\", "/")], input, {
      encoding: "utf8",
      env: { PATH: dir },
      ...(cwd === undefined ? {} : { cwd }),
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
 * placeholder (default `no`, its first run); `null` leaves the placeholder as documented.
 * `recordHost` and `recordDb` are what the operator writes over the target record's placeholders
 * (default the host and database of `SECRET_URL`); `null` leaves a placeholder. `xtrace` turns on
 * `set -x` in the shell that runs the block, as an operator's shell might have it. Every setting is
 * written into the script, since no environment is passed on.
 */
function runSecretBlock(
  block: string,
  options: {
    fail?: string;
    failPrintf?: boolean;
    input?: string;
    pastNoReturn?: string | null;
    recordHost?: string | null;
    recordDb?: string | null;
    xtrace?: boolean;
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
    options.xtrace === true ? "set -x" : "",
  ].join("\n");
  const pastNoReturn = options.pastNoReturn === undefined ? "no" : options.pastNoReturn;
  const filled = block.replaceAll("<machine id>", "m1");
  const withRun = pastNoReturn === null ? filled : filled.replaceAll(PLACEHOLDER, pastNoReturn);
  const [hostPlaceholder, dbPlaceholder] = RECORD_PLACEHOLDERS;
  const recordHost = options.recordHost === undefined ? RECORD_HOST : options.recordHost;
  const recordDb = options.recordDb === undefined ? RECORD_DB : options.recordDb;
  const withHost = recordHost === null ? withRun : withRun.replaceAll(hostPlaceholder, recordHost);
  const withRecord = recordDb === null ? withHost : withHost.replaceAll(dbPlaceholder, recordDb);
  const script = `${stubs}\n${withRecord}\necho "AFTER rc=$? urls=\${WORKER_URL-unset},\${WEB_URL-unset},\${DEPLOY_URL-unset}"\n`;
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

/**
 * The target record: the database the dump was loaded into, written down from the connection that
 * loaded it, so that no later typed URL can define it. The docs' step 2 loads the dump and writes
 * it; step 3 compares the runbook's URL with it before the psql command. ADR 0033 mirrors the
 * database docs.
 */
const TARGET_RECORD =
  "Choose the **target record** in the Neon console before the load: the endpoint host of the Neon project or branch you created for this restore and the name of the database you created there, as the console shows them (not verified), never a host or a name read from a URL you type.";
const CONSOLE_ANCHOR =
  "Load the dump only through the record-bound block ([Running psql on the recorded target](../operations/deployment.md#running-psql-on-the-recorded-target)) with `STEP='restore'`: it builds the connection from the record, drops every inherited `PG*` variable and runs `pg_restore` only once `SELECT current_database()` returns the recorded database.";
const RUNBOOK_COMPARE =
  "Run it with the record-bound psql block ([Running psql on the recorded target](../operations/deployment.md#running-psql-on-the-recorded-target)) and `STEP='3'`: the block builds psql's URL from the record, drops every inherited `PG*` variable and runs the runbook only once `SELECT current_database()` returns the recorded database;";
/** Where step 3's and 4's checks run: the same block, as an operator session. */
const RUNBOOK_CHECKS = "Run its check and those of 4 in the same block with `STEP='session'`.";
const RECORD_USE =
  "The worker's session check after its start and the checks of the URLs the apps are given are built from this record, never from those URLs.";
/** The logical restore's steps, in this order, in the database docs and ADR 0033. */
const RESTORE_STEPS = [
  "1. **Stop both apps",
  "2. **Load the dump into the new cluster**",
  "3. **Run the logical-restore runbook**",
  "4. **Run the reset-token and the session runbooks**",
  "5. **Start the worker, then the web app**",
] as const;
/** What each bring-back block reads, as the operator sets it at the block's top. */
const RECORD_HOST = "new-cluster.example.test";
const RECORD_DB = "ticketarena";
const RECORD_PLACEHOLDERS = ["<recorded host>", "<recorded database>"] as const;
/** Characters that would end a record's host or database early, or add a port or a host, in a URL. */
const RECORD_BAD_CHARACTERS = ["?", "/", "@", "#", ",", ":", "&", "%", " ", "\t"] as const;
const BLOCK_RECORD_CHECK =
  "Each block below also reads the target record, which you set at its top as `RECORD_HOST` and `RECORD_DB`, as you set `PAST_NO_RETURN`: a placeholder left in or an empty value stops it before it reads the URL. After `read -rs` the block takes the URL's host and database with shell builtins, so the URL reaches no argv and is never printed, compares them with the record, and on any difference prints which one differs and stops before any secret update.";
/** The query whitelist each bring-back block applies, since libpq lets a parameter override the target. */
const BLOCK_QUERY_CHECK =
  "It also stops there on a URL whose query holds any parameter but `sslmode`, `channel_binding`, `application_name` and `connect_timeout`, or one of them twice, on a URL naming several hosts or a port other than 5432, and on a URL holding a `#`: libpq lets a query parameter such as `host`, `hostaddr`, `port`, `dbname`, `user`, `service` or `options` override what the authority and the path name, so a URL whose host and database match the record could still reach another server.";
/** What each bring-back block refuses before it splits the URL at all. */
const BLOCK_SCHEME_RULE =
  "Before it splits the URL, the block stops unless the URL starts exactly with `postgresql://` or `postgres://`, in lower case, and on a `\\`, a tab or any other control character anywhere in it: libpq, `pg` and the block's own split could each read such a URL in their own way.";
/** How the bring-back blocks split the URL: `pg`'s reading, not the last `@` of the string. */
const BLOCK_AUTHORITY_RULE =
  "For a URL starting `postgresql://` or `postgres://`, the block reads it as `pg` (and the apps' drivers) does: the authority runs from after `scheme://` to the first `/`, the host is what follows the authority's last `@`, up to the port, and the database is everything after that first `/`, up to `?`. libpq ends the userinfo at the first `@` instead, so a raw `@` in a password must be written as `%40` for psql. Either way the result fails safe: libpq then reads a host holding an `@`, which reaches no server, let alone another one. A database holding a `/` or an `@` stops the block. libpq needs a `/` in the password percent-encoded (`%2F`): a raw one ends the authority early, so the block reads another host or port and stops, as libpq would not reach the recorded host either.";
/** The values each allowed query parameter may take: a weaker `sslmode` would drop TLS. */
const BLOCK_VALUE_CHECK =
  "Of those parameters it accepts `sslmode` only as `require`, `verify-ca` or `verify-full`, `channel_binding` only as `require` or `prefer`, `application_name` only of letters, digits, `.`, `_` and `-`, and `connect_timeout` only of digits, and it stops on a second `?`: `sslmode=disable`, `allow` or `prefer` would let the app connect without TLS.";
/** A record value a URL would read differently stops a block before it reads anything secret. */
const BLOCK_RECORD_CHARS =
  "A record value holding `?`, `/`, `@`, `#`, `,`, `:`, `&`, `%` or whitespace stops the block too, before it reads the URL: inside a URL such a value would end the host or the database early, or name a port or a second host.";
const NOTE_AUTHORITY_RULE =
  "A blokk a bontás előtt megáll, ha az URL nem pontosan `postgresql://` vagy `postgres://` előtaggal kezdődik (kisbetűvel), vagy bárhol `\\`-t, tabot vagy más vezérlőkaraktert tartalmaz. A `postgresql://` vagy `postgres://` kezdetű URL-t úgy bontja, ahogy a `pg` (és az appok driverei): az authority a `scheme://` utáni első `/`-ig tart, a host az authority utolsó `@`-ja utáni rész a portig, az adatbázis pedig az első `/` utáni rész a `?`-ig. A libpq viszont az első `@`-nál zárja le a userinfót, ezért psql-hez a jelszó nyers `@`-ját `%40`-ként kell írni. Az eredmény így is, úgy is biztonságosan hibázik: a libpq ilyenkor `@`-t tartalmazó hostot olvas, amely egyetlen szerverhez sem visz, másikhoz sem.";
const NOTE_VALUE_CHECK =
  "Az `sslmode` csak `require`, `verify-ca` vagy `verify-full`, a `channel_binding` csak `require` vagy `prefer` lehet";
const NOTE_BLOCK_QUERY =
  "A blokkok az URL lekérdezésében csak az `sslmode`, `channel_binding`, `application_name` és `connect_timeout` paramétert engedik, mindegyiket egyszer";
const NOTE_RECORD_PSQL =
  "A runbookok és az operátor ellenőrzései a feljegyzéshez kötött psql blokkban futnak";
/** Step 4's old-password check runs through the block too: nothing in step 4 runs on a typed URL. */
const NOTE_OLD_PASSWORD_BLOCK =
  "Kivétel nincs: a 4. lépés 3. alpontja, a régi jelszó elutasításának ellenőrzése is ebben a blokkban fut (`STEP='old-password'`), a direkt és a `-pooler` végponton.";
/** The dump runs through the record-bound block, on the old cluster's record. */
const DUMP_TAKE =
  "Take the dump with that block, `STEP='dump'` and `DUMP_DIR` set to an existing directory outside the checkout: it runs `pg_dump` on the connection built from the old cluster's record, and only once `SELECT current_database()` returns the recorded database, into a new private directory it creates under `DUMP_DIR`, and prints the dump's path, which `STEP='restore'` takes as `DUMP_FILE`. **If you stop** checks the URLs it gives back against this record.";
/**
 * Where step 4.3's old password comes from: a source recorded before anything is taken off, since
 * step 3 removes the Vercel variable and Fly and GitHub secrets cannot be read back.
 */
const PASSWORD_SOURCE_STEP =
  "**Before step 1, record where each old password can be verified.** Find the role each app's URL names, as step 4 says, and for each role write down where the password the apps were deployed with can be checked: the secure record or password manager entry their `DATABASE_URL` secrets were set from.";
const PASSWORD_SOURCE_WHY =
  "Do it now, before any secret is removed, any password is reset and the worker is stopped: step 3 removes the web app's Vercel `DATABASE_URL`, step 4 resets the passwords, Fly and GitHub secrets cannot be read back, and earlier deployments keep using the old password.";
const PASSWORD_SOURCE_STOP =
  "If any role has no source you can verify, stop here, before anything is taken off: nothing has changed yet.";
const OLD_PASSWORD_COPY =
  "Copy the old password from the source recorded before step 1, the secure record or password manager entry the apps' `DATABASE_URL` secrets were set from (the part between `:` and `@` of the URL, percent-decoded); never type it from memory, and never read it from Vercel's project variables: step 3 removed the Production one.";
/** Dump mode runs only on native Linux and macOS: Windows and WSL are refused. */
const DUMP_WINDOWS_PROSE = [
  "`dump` runs only where these checks and `umask 077` mean something: unless `command uname -s` prints `Linux` or `Darwin`, it stops before it reads the password, so a Windows shell (Git Bash, Cygwin, or MSYS2's `MINGW*`, `MSYS*`, `UCRT64*` and `CLANG*` shells), an empty answer and any other platform are refused.",
  "On Windows the owner and mode checks are synthetic, every directory reading as owned by you and `drwxr-xr-x`, and `umask 077` does not limit the NTFS permissions that the new directory and the file native `pg_dump.exe` creates inherit, so another local account could read the dump.",
  "Under WSL `uname -s` prints `Linux`, so when `command uname -r` holds `microsoft` or `Microsoft`, `WSL_DISTRO_NAME` is set, or `/proc/sys/fs/binfmt_misc/WSLInterop` exists, `dump` stops there too, before it reads the password, whatever `DUMP_DIR` is: a Windows drive can be mounted anywhere under WSL, not only under its automount root, and a resolved path does not show which filesystem lies under it, so the block cannot verify that the dump stays private there.",
  "The detection relies on these three signals only: on a custom kernel or setup that shows none of them, telling WSL apart is the operator's responsibility.",
  "Take the dump from native Linux or macOS.",
  "`command` keeps a shell function or alias named `uname` from changing the check.",
  "The block runs in a fork of your shell, so the functions and aliases it inherits for `psql`, `pg_dump` and the other tools are your own environment, not a trust boundary.",
  "`restore` and the other modes run on Windows and under WSL too: they only read.",
  "`DUMP_DIR`'s own `[ -O ]` test is not exercised, since a test cannot make a directory another user owns; the owner test of the directories above it is exercised through a stubbed `find`.",
  "so it overwrites nothing and, on a local POSIX filesystem only, keeps the dump private to your user.",
  "`DUMP_DIR` must not be on a network share (SMB or NFS), a VM shared folder or a bind mount from another host: the block cannot detect these, since their mount options can make the owner and the mode look private.",
] as const;
/** The WSL wording of the drive-prefix check this block no longer has. */
const DUMP_WSL_PREFIX_STALE = [
  "and the resolved `DUMP_DIR` lies under `/mnt/`, a Windows drive",
  "or from WSL with `DUMP_DIR` on its Linux filesystem",
  "`wsl_mounts=/mnt/`",
  "`restore` and the other modes run on Windows too: they only read.",
  "so it overwrites nothing and only your user can read the dump",
] as const;
/** Printed, with `uname -s`'s answer quoted after it, where `dump` refuses the platform. */
const DUMP_OFF_PLATFORM = "dump keeps the dump private only on Linux or macOS, not on";
/** Printed where `dump` refuses to run under WSL. */
const DUMP_UNDER_WSL =
  "dump does not run under WSL, where the filesystem under DUMP_DIR cannot be verified: take the dump from native Linux or macOS: stop";
/** Printed where `ls` marks an ACL on `DUMP_DIR`, on the dump's new directory, or on the dump. */
const DUMP_DIR_ACL = "DUMP_DIR has an ACL, which may give others access to the dump: stop";
const DUMP_NEW_DIR_ACL =
  "the dump's new directory has an ACL or cannot be listed, which may give others access to the dump: stop";
const DUMP_FILE_ACL =
  "the dump has an ACL or cannot be listed, which may give others access to it: stop";
/** Printed after `DUMP_FILE_ACL` once the block has deleted the dump and its directory. */
const DUMP_FILE_DELETED = "the dump was deleted";
/** Printed on Linux where `ls --version` names no GNU coreutils, which marks an ACL with `+`. */
const DUMP_NEEDS_GNU_LS =
  "dump needs GNU coreutils ls first on PATH to see ACLs (BusyBox's and uutils' ls are not checked; on Ubuntu install coreutils-from-gnu): stop";
/** Printed on macOS where `ls -lde` cannot list `DUMP_DIR`, as GNU `ls` cannot (it has no `-e`). */
const DUMP_NEEDS_MACOS_LS =
  "cannot list DUMP_DIR with ls -lde: macOS's own /bin/ls must be first on PATH (GNU ls from Homebrew has no -e): stop";
/** Printed where a directory from `/` down to `DUMP_DIR`, quoted, can be changed by another account. */
const changeableBy = (dir: string) => `'${dir}' can be changed by another account: stop`;
/** Why `dump` checks every directory on the resolved path to `DUMP_DIR`, in deployment.md. */
const DUMP_PATH_PROSE =
  "`dump` also stops before it reads the password unless every directory on the resolved path, from `/` down to `DUMP_DIR` itself, is owned by root or by your user and is not writable by group or others unless it has the sticky bit (`find -user`, `find -perm`): another account that may rename an entry in a directory above `DUMP_DIR` could swap the checked directory for its own before `pg_dump` resolves the path again, and a sticky directory such as `/tmp` lets no one rename an entry they do not own.";
/** Why `dump` reads the ACLs above `DUMP_DIR` on macOS alone, in deployment.md. */
const DUMP_ANCESTOR_ACL_PROSE = [
  "On macOS `dump` also runs `ls -lde` on each directory above `DUMP_DIR` on that path, from `/` down, and stops before it reads the password when one has an ACL entry that grants something (an entry line with `allow`), since such an entry can let another account rename what lies below without any mode bit showing it.",
  "Deny-only ACLs above `DUMP_DIR` pass, such as the `group:everyone deny delete` entry macOS gives each home directory, since a deny entry grants no one anything; `DUMP_DIR` itself, the new directory and the dump stay refused on any ACL, since those pass their entries on to the dump.",
  "On Linux this needs no listing: an ACL entry that grants write widens the mask, which shows in the group bits the `find -perm` test reads.",
] as const;
/** The same, in the learning note. */
const NOTE_DUMP_ANCESTOR_ACL = [
  "macOS-en a `dump` ezen az úton a `DUMP_DIR` fölötti minden könyvtáron, `/`-től lefelé, az `ls -lde`-t is lefuttatja, és a jelszó beolvasása előtt megáll, ha valamelyiken olyan ACL-bejegyzés van, amely engedélyez valamit (`allow`-t tartalmazó bejegyzéssor),",
  "A `DUMP_DIR` fölötti, csak tiltó ACL-ek átmennek, mint a `group:everyone deny delete` bejegyzés, amelyet a macOS minden saját könyvtárra tesz, mert a tiltó bejegyzés senkinek sem ad semmit; maga a `DUMP_DIR`, az új könyvtár és a dump bármilyen ACL-lel megállítja a blokkot, mert ezek bejegyzései átszállnak a dumpra.",
  "Linuxon erre nincs szükség: az írást engedő ACL-bejegyzés kiszélesíti a maszkot, és az a csoportbitekben látszik, amelyeket a `find -perm` vizsgál.",
] as const;
/** Printed where the path `DUMP_DIR` or `DUMP_FILE` resolves to holds a control character. */
const resolvesToControl = (name: string) =>
  `${name} resolves to a path holding a control character: stop`;
/** Printed on macOS where a directory above `DUMP_DIR`, quoted, has an ACL entry that allows. */
const ancestorAcl = (dir: string) =>
  `'${dir}' has an ACL that allows access, which may let another account rename what lies below: stop`;
/** The earlier wording that refused every `DUMP_DIR` under a macOS home directory. */
const DUMP_HOME_REFUSED_STALE = [
  "so a `DUMP_DIR` under your home is refused there",
  "ezért ott a saját könyvtár alatti `DUMP_DIR`-t elutasítja",
] as const;
/** The same as `DUMP_PATH_PROSE`, in the learning note. */
const NOTE_DUMP_PATH =
  "A `dump` a jelszó beolvasása előtt akkor is megáll, ha a feloldott útvonal bármelyik könyvtára `/`-től a `DUMP_DIR`-ig nem a rooté vagy az operátoré, vagy a csoport vagy más írhatja, és nincs rajta sticky bit (`find -user`, `find -perm`): aki a `DUMP_DIR` fölötti könyvtárban átnevezhet egy bejegyzést, az ellenőrzött könyvtárat a sajátjára cserélhetné, mielőtt a `pg_dump` újra feloldja az útvonalat; egy sticky könyvtárban, mint a `/tmp`, senki sem nevezheti át a más bejegyzését.";
/** The gate's local tool needs, in README.md. */
const README_TEST_PREREQUISITES =
  "On Linux the gate needs GNU coreutils `ls` (on Ubuntu 25.10 and later, install `coreutils-from-gnu`) and the `acl` package (`setfacl`); on macOS it needs the system's own `/bin/ls`.";
/** Printed after `DUMP_FILE_ACL` where the dump was deleted but its directory could not be. */
const DUMP_DIR_LEFT =
  "could not remove the dump's directory after deleting the dump: delete it with";
/** Why and how `dump` refuses ACLs, in deployment.md. */
const DUMP_ACL_PROSE = [
  "`dump` refuses ACLs as well: before it reads the password it stops when `DUMP_DIR` has one, after `mktemp -d` it stops when the new directory has one and removes that directory, and after `pg_dump` it stops when the dump has one and deletes the dump and its directory.",
  "An inherited ACL (macOS) or a default ACL (Linux) on `DUMP_DIR` passes to the new directory and the dump, and can give another local account access to them past the owner, mode and `umask 077` checks.",
  "On Linux the check needs GNU coreutils `ls` first on PATH, which marks an entry that has an ACL with a `+` after its mode: unless `command ls --version` names `GNU coreutils`, `dump` stops before it reads the password.",
  "BusyBox's `ls` marks no ACL, and how uutils' `ls`, the default `ls` of Ubuntu 25.10 and 26.04 (`ls (uutils coreutils) …`), marks one is not verified, so both are refused; on Ubuntu, install `coreutils-from-gnu` to put GNU's back.",
  "The check trusts GNU `ls` to be built with ACL support, as distributions build it: one built without it marks no ACL, and `dump` cannot tell.",
  "On macOS the check reads the ACL entries from `ls -lde`, which lists them on lines below the entry's own, because the `@` that `ls -l` prints for extended attributes hides the `+` of an ACL.",
  "There macOS's own `/bin/ls` must be first on PATH, since GNU `ls` from Homebrew has no `-e`: when `ls -lde` cannot list `DUMP_DIR`, `dump` says so and stops.",
  "Git Bash's `ls` is not involved: `dump` refuses Windows anyway.",
  "If it cannot remove the new directory it says to delete it.",
  "If it cannot delete the dump it prints the same quoted `rm -- '…' && rmdir -- '…'` command it prints after a dump, and if it deleted the dump but not its directory it prints only the quoted `rmdir -- '…'`.",
] as const;
const NOTE_DUMP_RESTORE =
  "A dump (`STEP='dump'`, a régi cluster feljegyzésén) és a visszatöltés (`STEP='restore'`, a célfeljegyzésen) is a feljegyzéshez kötött blokkban fut";
/** The dump goes into a fresh private directory; its path is resolved physically, links included. */
const NOTE_DUMP_DIR =
  "A `dump` mód a `DUMP_DIR` alatt `mktemp -d`-vel új könyvtárat hoz létre `umask 077` mellett, abba írja az `identity.dump`-ot, és kiírja az útvonalát, amelyet a `restore` `DUMP_FILE`-ként kap; így semmit sem ír felül.";
const NOTE_OLD_PASSWORD_CHECK =
  "Előbb az új jelszóval kapcsolódik a feljegyzés direkt hostjára és annak `-pooler` alakjára, és mindkettőnek a feljegyzett adatbázist kell visszaadnia; csak ezután próbálja a régi jelszót, és csak akkor enged tovább, ha mindkét végpont pontos elutasítással utasítja el: a Postgres alakjában (`password authentication failed for user \"<role>\"`) vagy a Neon TCP proxyjának alakjában (`password authentication failed for user '<role>'`), mindkettő a blokk teljes szerepkörnevével, így az `'app28P01'` nem az `app` elutasítása.";
/** The old-password match is on the English server text, and a missing role is ruled out elsewhere. */
const NOTE_OLD_PASSWORD_LIMITS = [
  "A psql alapértelmezett hibaüzenete nem tartalmaz SQLSTATE-et, ezért a blokk az angol üzenetszövegre illeszt: minden más szöveg, a lokalizált üzenet is, megállítja a blokkot, és egyik alakot sem ellenőriztük élő Neon végponton.",
  "Jelszavas hitelesítésnél a nem létező szerepkör ugyanezt az üzenetet kapja, ezért a hiányzó szerepkört az új jelszó sikeres kapcsolódása zárja ki, nem az elutasítás.",
  "A régi jelszót abból a forrásból kell átmásolni, amelyet az operátor az 1. lépés előtt feljegyzett (a biztonságos feljegyzés vagy jelszókezelő-bejegyzés, amelyből az appok `DATABASE_URL` titkai készültek), nem emlékezetből beírni és nem a Vercel projektváltozóiból kiolvasni, mert a 3. lépés a Production változót törli; az ellenőrzés csak azt bizonyítja, hogy a beírt szöveget elutasítja a szerver.",
  "Ha valamelyik szerepkörnek nincs ellenőrizhető forrása, az operátor még az 1. lépés előtt megáll, amikor még semmi sem változott.",
  "Végpontonként csak azon a címen bizonyított az elutasítás, amelyet a psql elért: ha a hostnév több címre oldódik fel, a libpq egy hitelesítési hiba után nem próbálja a többit.",
] as const;
/** The dump's own checks, its printed cleanup and the block's `set +x`, in the learning note. */
const NOTE_DUMP_CHECKS = [
  "A `dump` csak akkor olvassa be a jelszót, ha a `DUMP_DIR` az operátoré (`[ -O ]`), és sem a csoport, sem más nem írhatja (`find -perm`).",
  NOTE_DUMP_PATH,
  ...NOTE_DUMP_ANCESTOR_ACL,
  "A `dump` csak akkor halad tovább, ha a `command uname -s` `Linux`-ot vagy `Darwin`-t ír ki; minden más (Windowson a Git Bash, a Cygwin és az MSYS2 `MINGW*`, `MSYS*`, `UCRT64*` és `CLANG*` héjai, az üres kimenet, bármely ismeretlen platform) a jelszó beolvasása előtt megállítja, mert Windowson a tulajdonos- és jogosultság-ellenőrzés szintetikus, az `umask 077` pedig nem korlátozza az új könyvtár és a natív `pg_dump.exe` által létrehozott fájl örökölt NTFS-jogosultságait, így egy másik helyi fiók olvashatná a dumpot; a dumpot natív Linuxról vagy macOS-ről kell készíteni.",
  "WSL alatt a `uname -s` `Linux`, ezért ha a `command uname -r` `microsoft`-ot vagy `Microsoft`-ot tartalmaz, a `WSL_DISTRO_NAME` be van állítva, vagy létezik a `/proc/sys/fs/binfmt_misc/WSLInterop`, a `dump` a jelszó előtt megáll, bármi is a `DUMP_DIR`: WSL alatt egy Windows-meghajtó bárhová csatolható, nem csak az automount gyökere alá, és a feloldott útvonalból nem látszik, milyen fájlrendszer van alatta, így a blokk nem tudja ellenőrizni, hogy a dump privát marad-e.",
  "A felismerés csak erre a három jelre támaszkodik: egy egyedi kernelen vagy beállításon, amely egyiket sem mutatja, a WSL felismerése az operátor felelőssége.",
  "A dumpot csak helyi POSIX fájlrendszeren tartja az operátor saját felhasználójánál; a `DUMP_DIR` nem lehet hálózati megosztáson (SMB vagy NFS), VM megosztott mappájában vagy más hostról jövő bind mountban, mert ezeket a blokk nem tudja felismerni: a csatolási opciók miatt a tulajdonos és a jogosultság privátnak látszhat.",
  "A rendszer saját `uname`-jével a teszt a platformra állít: Windowson és WSL alatt megáll (WSL alatt a WSL-üzenettel, psql-hívás nélkül), máshol lefut.",
  "A `command` miatt egy `uname` nevű shellfüggvény vagy alias nem változtat az ellenőrzésen; a blokk az operátor shelljének forkjában fut, így az örökölt `psql`, `pg_dump` és hasonló függvények és aliasok az operátor saját környezete, nem bizalmi határ.",
  "A `restore` és a többi mód Windowson és WSL alatt is fut, mert csak olvas.",
  "A `dump` ACL-t sem enged: a jelszó beolvasása előtt megáll, ha a `DUMP_DIR`-en ACL van, a `mktemp -d` után megáll és törli az új könyvtárat, ha azon van, a `pg_dump` után pedig megáll, és törli a dumpot és a könyvtárát, ha a dumpon van.",
  "Egy örökölt (macOS) vagy alapértelmezett (Linux) ACL a `DUMP_DIR`-en átszáll az új könyvtárra és a dumpra, és egy másik helyi fióknak hozzáférést adhat hozzájuk, megkerülve a tulajdonos-, a jogosultság- és az `umask 077`-ellenőrzést.",
  "Linuxon az ellenőrzéshez a PATH-on elsőként GNU coreutils `ls` kell, amely az ACL-lel rendelkező bejegyzés jogosultság-mezője után `+` jelet ír: ha a `command ls --version` nem nevezi meg a `GNU coreutils`-t, a `dump` a jelszó beolvasása előtt megáll.",
  "A BusyBox `ls`-e nem jelöli az ACL-t, az Ubuntu 25.10 és 26.04 alapértelmezett uutils `ls`-ének (`ls (uutils coreutils) …`) jelölését pedig nem ellenőriztük, ezért mindkettőt elutasítja; Ubuntun a `coreutils-from-gnu` csomag telepítése hozza vissza a GNU-ét.",
  "Az ellenőrzés megbízik abban, hogy a GNU `ls` ACL-támogatással készült, ahogy a disztribúciók építik: az enélkül fordított `ls` nem jelöli az ACL-t, és ezt a `dump` nem veszi észre.",
  "macOS-en az ellenőrzés az `ls -lde` által kiírt ACL-bejegyzéseket olvassa, mert az `ls -l` a kiterjesztett attribútumok `@` jelével elfedi az ACL `+` jelét.",
  "Ott a macOS saját `/bin/ls`-ének kell elsőnek lennie a PATH-on, mert a Homebrew-ból telepített GNU `ls`-nek nincs `-e` kapcsolója: ha az `ls -lde` nem tudja listázni a `DUMP_DIR`-t, a `dump` ezt kiírja és megáll.",
  "A Git Bash `ls`-e nem számít: a `dump` Windowson amúgy is megáll.",
  "Ha az új könyvtárat nem tudja törölni, kiírja, hogy törölni kell.",
  "Ha a dumpot nem tudja törölni, ugyanazt az idézett `rm -- '…' && rmdir -- '…'` parancsot írja ki, mint egy sikeres dump után; ha a dumpot törölte, de a könyvtárát nem, csak az idézett `rmdir -- '…'` parancsot írja ki.",
  "A `restore` megáll, ha a `DUMP_FILE` `/`-re végződik, szimbolikus link, vagy nem egy `ticketarena-dump.*` nevű, a `dump` által létrehozott könyvtárban van.",
  "A dumpot és a könyvtárát a visszaállítás igazolása után a `dump` által kiírt paranccsal kell törölni (`rm -- '<dump fájl>' && rmdir -- '<könyvtára>'`, kiírt, bash számára idézett útvonalakkal), amely csak ezt a fájlt és az üres könyvtárát törli.",
  "A blokk első parancsa `set +x`, ahogy a visszahozó blokkoké is, így egy örökölt `set -x` sem írja ki a jelszót vagy az URL-t.",
] as const;
const NOTE_IFS =
  "A blokk a `compgen -e` listáját soronként olvassa (`while IFS= read -r name`), a jelszót `IFS= read -rs`-sel, így sem a törlés, sem az újraellenőrzés, sem a jelszó nem függ a hívó `IFS`-étől.";
const WEB_POOLER_HOST =
  "The block accepts as `WEB_URL`'s host the recorded host or its `-pooler` form, `<first label>-pooler.<rest>`.";
const DUMP_RECORD =
  "Choose the **old cluster's record** first, in the Neon console: the endpoint host of the production project (the direct host, not its `-pooler` form) and the name of the database the apps use, as the console shows them (not verified), never a host or a name read from a URL you type. Every query of this step, 3's check that the old password is refused, and the dump run through the record-bound block on it ([Running psql on the recorded target](#running-psql-on-the-recorded-target)): `STEP='session'` for the queries, `STEP='old-password'` for 3's check and `STEP='dump'` for the dump. Nothing in this step runs psql on a typed URL.";
const OLD_CLUSTER_RECORD =
  'On this path the target record is the **old cluster\'s record**, chosen in the Neon console at the start of step 4 of "Take the apps off" and the one the dump was taken on, never one built from a URL you type here.';
const RECORD_LIMIT =
  "The records are only as good as the operator's reading of the Neon console: every later comparison is made against them, and the record-bound block proves that each connection reaches a server holding a certificate for the recorded host and a database of the recorded name, not that the record names the right project or branch (not verified).";
const NOTE_RECORD =
  "A célfeljegyzést az operátor a dump visszatöltése előtt a Neon konzolon választja ki: az erre a visszaállításra létrehozott projekt vagy branch végpontjának hostja és az ott létrehozott adatbázis neve, sosem egy beírt URL-ből.";
const NOTE_RECORD_LIMIT =
  "A feljegyzések csak annyira jók, amennyire az operátor a Neon konzolt olvasta: minden későbbi összevetés ehhez mér, a feljegyzéshez kötött blokk pedig azt bizonyítja, hogy a kapcsolat a feljegyzett hostra szóló tanúsítványú szerverhez és a feljegyzett nevű adatbázishoz ér, azt nem, hogy a feljegyzés a jó projektet vagy branchet nevezi meg (nem ellenőrzött).";
const NOTE_BLOCK_RECORD =
  "A worker, a web és a deploy blokkja maga veti össze a beírt URL hostját és adatbázisát a blokk tetején beállított `RECORD_HOST` és `RECORD_DB` értékkel, és bármilyen eltérésnél a titokfrissítés előtt megáll.";
const NOTE_OLD_RECORD =
  "A „If you stop” úton a régi cluster feljegyzése az, amelyet az operátor a 4. lépés elején a Neon konzolon választott ki, és amelyen a dump készült";

/**
 * Step 1's positive check: a session of the worker's role carrying this run's name, on the database
 * the operator's check URL reaches, which must be the one in the target record.
 */
const WORKER_SESSION_QUERY =
  "SELECT pid, application_name, client_addr FROM pg_stat_activity WHERE usename = '<role>' AND datname = current_database() AND current_database() = '<recorded database>' AND application_name = '<worker application_name>' AND pid <> pg_backend_pid();";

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

  /** The database name a URL's path names, as the target record holds it. */
  function databaseName(url: string): string {
    return parse(url).database ?? "";
  }

  /**
   * Step 1's documented query, or a variant of it, run as the operator on `on` (the fixture's
   * client by default), with `recorded` as the target record's database name (the fixture's own
   * database by default).
   */
  async function workerSessions(
    name: string,
    query: string = WORKER_SESSION_QUERY,
    options: { on?: pg.Client; recorded?: string } = {},
  ) {
    const on = options.on ?? client;
    const recorded = options.recorded ?? databaseName(database.url);
    const { rows } = await on.query<{ current_user: string }>("SELECT current_user");
    const role = rows[0]?.current_user ?? "";
    const sql = query
      .replace("'<role>'", "$1")
      .replace("'<worker application_name>'", "$2")
      .replace("'<recorded database>'", "$3");
    expect(sql).not.toContain("'<");
    // A variant without the record's check binds no third parameter, which Postgres would refuse.
    const params = sql.includes("$3") ? [role, name, recorded] : [role, name];
    return (await on.query<{ application_name: string }>(sql, params)).rows;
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

  it("finds no row when the check URL reaches another database than the recorded one, even where the worker's named session is", async () => {
    // The worker and the operator both started from the same wrong but working URL: `other`.
    const name = "ticketarena-worker-20270106T101700Z";
    const recorded = databaseName(database.url);
    expect(databaseName(other.url)).not.toBe(recorded);
    const worker = createPrismaClient({
      connectionString: workerUrl(other.url, name),
      driver: "pg",
    });
    const operator = new pg.Client({ connectionString: other.url });
    await operator.connect();
    try {
      await worker.$queryRaw`SELECT 1`;
      const recordFilter = " AND current_database() = '<recorded database>'";
      expect(WORKER_SESSION_QUERY).toContain(recordFilter);
      // The positive control: without the record's check, the worker's own name passes there.
      const unrecorded = WORKER_SESSION_QUERY.replace(recordFilter, "");
      expect(
        (await workerSessions(name, unrecorded, { on: operator })).length,
      ).toBeGreaterThanOrEqual(1);
      expect(
        (
          await workerSessions(name, WORKER_SESSION_QUERY, {
            on: operator,
            recorded: databaseName(other.url),
          })
        ).length,
      ).toBeGreaterThanOrEqual(1);

      expect(await workerSessions(name, WORKER_SESSION_QUERY, { on: operator, recorded })).toEqual(
        [],
      );
    } finally {
      await operator.end();
      await worker.$disconnect();
    }
  });
});

describe("the logical restore's target record", () => {
  it("is chosen in the console and the dump loaded through it, by a step of its own between stopping the apps and the runbook, in every doc of the steps", () => {
    for (const doc of DOCS) {
      const text = docText(doc);
      const at = RESTORE_STEPS.map((step) => text.indexOf(step));
      for (const [index, step] of RESTORE_STEPS.entries()) {
        expect(at[index], `${doc}: ${step}`).toBeGreaterThan(-1);
        expect(at[index], `${doc}: ${step} in order`).toBeGreaterThan(at[index - 1] ?? -1);
      }
      const [, load = -1, runbookStep = -1, tokenStep = -1] = at;
      for (const step of [TARGET_RECORD, CONSOLE_ANCHOR, RECORD_USE]) {
        expect(text.indexOf(step), `${doc}: ${step}`).toBeGreaterThan(load);
        expect(text.indexOf(step), `${doc}: ${step}`).toBeLessThan(runbookStep);
      }
      // Step 3 compares the URL with the record first, and only then gives the command to run.
      const compare = text.indexOf(RUNBOOK_COMPARE);
      const command = text.indexOf(PSQL_COMMAND, runbookStep);
      expect(compare, `${doc}: ${RUNBOOK_COMPARE}`).toBeGreaterThan(runbookStep);
      expect(command, `${doc}: ${PSQL_COMMAND}`).toBeGreaterThan(compare);
      expect(command, `${doc}: ${PSQL_COMMAND}`).toBeLessThan(tokenStep);
      expect(text, doc).toContain(RUNBOOK_CHECKS);
      expect(text, doc).not.toContain("run its check and those of 4 on that URL too.");
      expect(text, doc).not.toContain(
        "compare the host and the database of the URL you give psql here with the record, character by character",
      );
      expect(text, doc).not.toContain("those of 3 on that URL");
      for (const stale of [
        "from the connection that loaded it",
        "Write down the **target record**",
        "on a password-free URL of the",
      ]) {
        expect(text, `${doc}: ${stale}`).not.toContain(stale);
      }
      expect(text, doc).not.toContain(
        "write down the **target record**: the host of the new cluster's direct URL you pass to psql here",
      );
    }
  });

  it("cites the token and session runbooks as step 4 wherever a step number is given", () => {
    expect(docText(DOCS[1] ?? "")).toContain(
      "They are supported as step 4 of the logical restore below;",
    );
    expect(tokenRunbook).toContain("-- Run once after a logical restore, as its step 4,");
    expect(sessionRunbook).toContain("-- Run once after a logical restore, as its step 4 with");
    const note = docText(LEARNING_NOTE);
    expect(note).toContain("a logikai visszaállítás 4. lépése");
    expect(note).not.toContain("a logikai visszaállítás 3. lépése");
  });

  it("is enforced by the worker's, the web app's and the deploy block, which say so in short", () => {
    const section = logicalRestoreSection().replace(/\s+/g, " ");
    expect(section).toContain(BLOCK_RECORD_CHECK);
    expect(section.indexOf(BLOCK_RECORD_CHECK)).toBeLessThan(
      section.indexOf("read -rs WORKER_URL"),
    );
    expect(section).toContain(WEB_POOLER_HOST);
    expect(section).toContain(BLOCK_QUERY_CHECK);
    expect(section).toContain(BLOCK_SCHEME_RULE);
    expect(section).toContain(BLOCK_AUTHORITY_RULE);
    expect(section).toContain(BLOCK_VALUE_CHECK);
    expect(section).toContain(BLOCK_RECORD_CHARS);
    const note = docText(LEARNING_NOTE).replace(/\s+/g, " ");
    expect(note).toContain(NOTE_AUTHORITY_RULE);
    expect(note).toContain(NOTE_VALUE_CHECK);
    for (const stale of [
      "any userinfo up to the last `@` before the query",
      "The block reads the URL as libpq and `pg` do",
      "Before typing `WEB_URL` into the block, compare",
      "Before typing `DEPLOY_URL` into the block, compare",
      "Before typing the worker's URL into the block, compare",
    ]) {
      expect(section, stale).not.toContain(stale);
    }
    // The comparison runs after the URL is read and before the first secret update.
    for (const [read, update] of [
      ["read -rs WORKER_URL", "fly secrets import"],
      ["read -rs WEB_URL", "vercel env add"],
      ["read -rs DEPLOY_URL", "gh secret set"],
    ] as const) {
      const block = bashBlockWith(read);
      const compare = block.indexOf('"$RECORD_HOST"', block.indexOf(read));
      expect(block.indexOf(read), read).toBeGreaterThan(-1);
      expect(compare, read).toBeGreaterThan(block.indexOf(read));
      expect(compare, read).toBeLessThan(block.indexOf(update));
      for (const placeholder of RECORD_PLACEHOLDERS) {
        expect(block, `${read}: ${placeholder}`).toContain(`'${placeholder}'`);
      }
    }
  });

  it("is chosen for the old cluster in the Neon console before step 4's queries and the dump, and stated once before If you stop's bring-backs", () => {
    const section = logicalRestoreSection().replace(/\s+/g, " ");
    const dumpRecord = section.indexOf(DUMP_RECORD);
    expect(dumpRecord).toBeGreaterThan(
      section.indexOf("4. Prove that every app writer has stopped."),
    );
    expect(dumpRecord).toBeLessThan(section.indexOf("**Bring them back**"));
    // The record is chosen before the first query of step 4, and the dump is taken through it.
    expect(dumpRecord).toBeLessThan(
      section.indexOf("Before 1, list every role that has a session"),
    );
    expect(section.indexOf(DUMP_TAKE)).toBeGreaterThan(dumpRecord);
    expect(section.indexOf(DUMP_TAKE)).toBeLessThan(section.indexOf("When `pg_dump` finishes"));
    const stop = section.indexOf("**If you stop** applies only before the point of no return:");
    const oldRecord = section.indexOf(OLD_CLUSTER_RECORD);
    expect(oldRecord).toBeGreaterThan(stop);
    expect(oldRecord).toBeLessThan(section.indexOf("- the worker, if it was stopped:"));
    expect(section.indexOf(OLD_CLUSTER_RECORD, oldRecord + 1)).toBe(-1);
    for (const stale of [
      "read from the Neon console's connection details before the block runs",
      "Here the target record is the old cluster's, built the same way as at the restore: the host of its direct URL",
      "Write down the **old cluster's record** when you take the dump",
      "from the connection `pg_dump` used",
      "on the URL you would have given `pg_dump`",
      "written down when the dump was loaded",
      "comes from the connection that loaded the dump",
      "Every query of this step and the dump run through the record-bound block",
      "Every query of this step but one",
      "it deliberately runs psql on typed URLs",
    ]) {
      expect(section, stale).not.toContain(stale);
    }
    const limits = section.slice(section.indexOf("**Limits, stated plainly:**"));
    expect(limits).toContain(RECORD_LIMIT);
    const note = docText(LEARNING_NOTE);
    for (const step of [
      NOTE_RECORD,
      NOTE_RECORD_LIMIT,
      NOTE_BLOCK_RECORD,
      NOTE_OLD_RECORD,
      NOTE_BLOCK_QUERY,
      NOTE_RECORD_PSQL,
      NOTE_OLD_PASSWORD_BLOCK,
      NOTE_DUMP_RESTORE,
      NOTE_DUMP_DIR,
      NOTE_OLD_PASSWORD_CHECK,
      ...NOTE_OLD_PASSWORD_LIMITS,
      ...NOTE_DUMP_CHECKS,
      NOTE_IFS,
    ]) {
      expect(note, step).toContain(step);
    }
    expect(note).not.toContain("(`28P01`, `password authentication failed`)");
    expect(note).not.toContain("hiányzó szerepkör, `28000`");
    for (const stale of [
      "A célfeljegyzés a dump visszatöltésekor készül",
      "abból a kapcsolatból, amelyet a `pg_dump` használt",
      "amennyire a visszatöltés URL-je",
      "a feloldott `DUMP_DIR` a `/mnt/` alatt van",
      "vagy WSL-ből, Linux fájlrendszeren",
      "`wsl_mounts=/mnt/`",
      "A `restore` és a többi mód Windowson is fut, mert csak olvas.",
      "a teszt a platformra állít: Windowson megáll, máshol lefut",
      "ahogy a GNU és a macOS `ls` teszi",
      ...DUMP_HOME_REFUSED_STALE,
    ]) {
      expect(note, stale).not.toContain(stale);
    }
    expect(note).not.toContain("a worker URL-jét beírás előtt összeveti vele");
    expect(note).not.toContain("szándékosan beírt URL-eken fut");
    expect(note).not.toContain("A `dump` mód meglévő fájlt nem ír felül");
    expect(note).not.toContain(
      "nem az aktuális könyvtár (a recovery checkout) alatti útvonal lehet",
    );
    expect(note).not.toContain("A runbook-lépés psql URL-jét az operátor a futtatás előtt");
  });
});

/** Statuses of a Deploy run that has not completed; GitHub's `action_required` is a conclusion. */
const UNFINISHED_STATUSES = ["queued", "in_progress", "waiting", "requested", "pending"] as const;
/** The one unfiltered, paginated listing of the Deploy workflow's runs the freeze check makes. */
const DEPLOY_RUN_JQ = '"total \\(.total_count)", (.workflow_runs[] | "run \\(.id) \\(.status)")';
/** The repository the listing names explicitly: this repository's `origin`. */
const REPOSITORY = "balirulez88/TicketArena";
const DEPLOY_RUN_QUERY = `gh api --paginate repos/${REPOSITORY}/actions/workflows/deploy.yml/runs?per_page=100 --jq ${DEPLOY_RUN_JQ}`;

/**
 * Runs the deploy-freeze check as documented, with `gh` stubbed: each call goes to stderr as
 * `CALL gh <args>`, and the stub prints `answer` as the listing's output (each page as gh's `--jq`
 * renders it), or fails with exit 7 after printing it when `fail` is set, as gh does on an HTTP
 * error.
 */
function runDeployRunCheck(answer: string, fail = false) {
  const lines =
    answer === ""
      ? ""
      : `printf '%s\\n' ${answer
          .split("\n")
          .map((line) => `'${line}'`)
          .join(" ")}`;
  const stub = `gh() { echo "CALL gh $*" >&2; ${lines}${lines === "" ? "" : ";"} ${fail ? "return 7" : "return 0"}; }`;
  const script = `${stub}\n${bashBlockWith("gh api --paginate")}\necho "AFTER rc=$?"\n`;
  const run = runGuardedBash(script, "");
  expect(run.marker, "the check reached a real CLI past its stub").toBe("");
  return { ...run, calls: run.stderr.split("\n").filter((line) => line.startsWith("CALL ")) };
}

/** One page of GitHub's "list workflow runs" answer, with a few of a run's real fields. */
type RunsPage = readonly [
  total: number,
  runs: ReadonlyArray<readonly [id: number, status: string]>,
];

function workflowRunsPage([total, runs]: RunsPage): string {
  return JSON.stringify({
    total_count: total,
    workflow_runs: runs.map(([id, status]) => ({
      id,
      name: "Deploy",
      head_branch: "main",
      event: "push",
      status,
      conclusion: status === "completed" ? "success" : null,
      workflow_id: 98765432,
    })),
  });
}

/**
 * The documented `--jq` expression, as the freeze block passes it to `gh api`, applied to each page
 * as gh does with `--paginate` (strings printed raw). A real jq runs it where one is on PATH, and
 * its absence fails the test on every platform but Windows, which has none by default: there an
 * evaluator of this one fixed expression stands in, and refuses any other expression.
 */
function documentedJqListing(pages: readonly RunsPage[]): string {
  const expression = bashBlockWith("gh api --paginate").match(/--jq '([^']*)'/)?.[1] ?? "";
  expect(expression).toBe(DEPLOY_RUN_JQ);
  const dir = mkdtempSync(join(tmpdir(), "runbook-jq-"));
  try {
    const files = pages.map((page, index) => {
      const file = join(dir, `page-${index + 1}.json`);
      writeFileSync(file, workflowRunsPage(page));
      return file;
    });
    const jq = spawnSync("jq", ["-r", expression, ...files], { encoding: "utf8" });
    if (jq.error === undefined) {
      expect(jq.stderr).toBe("");
      expect(jq.status).toBe(0);
      return jq.stdout.trimEnd();
    }
    // Only local Windows runs fall back, so they do not exercise jq's semantics; CI on Linux and
    // every other platform run the real jq, and fail without it.
    if (process.platform !== "win32") {
      throw new Error(
        `jq is not on PATH (${jq.error.message}): the deploy-freeze test runs the documented --jq expression with it; install jq`,
      );
    }
    // The fixed expression, page by page from the files jq would read: `"total \(.total_count)"`,
    // then `"run \(.id) \(.status)"` for each element of `.workflow_runs`.
    return files
      .flatMap((file) => {
        const page: { total_count: number; workflow_runs: { id: number; status: string }[] } =
          JSON.parse(readFileSync(file, "utf8"));
        return [
          `total ${page.total_count}`,
          ...page.workflow_runs.map((run) => `run ${run.id} ${run.status}`),
        ];
      })
      .join("\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Two pages of three runs, all completed, as the listing renders them. */
const COMPLETED_LISTING = [
  "total 3",
  "run 103 completed",
  "run 102 completed",
  "total 3",
  "run 101 completed",
].join("\n");

describe("the logical restore's deploy freeze", () => {
  it("lists every run in one unfiltered, paginated query and exits 0 when every run completed", () => {
    const run = runDeployRunCheck(COMPLETED_LISTING);

    expect(run.error).toBeUndefined();
    expect(run.calls).toEqual([`CALL ${DEPLOY_RUN_QUERY}`]);
    expect(run.calls.join("\n")).not.toContain("status=");
    expect(run.stdout).toContain("no unfinished Deploy run");
    expect(run.stdout).toContain("AFTER rc=0");
  });

  for (const status of UNFINISHED_STATUSES) {
    it(`exits non-zero and says to wait when one run is ${status}`, () => {
      const run = runDeployRunCheck(
        COMPLETED_LISTING.replace("run 102 completed", `run 102 ${status}`),
      );

      expect(run.error).toBeUndefined();
      expect(run.stdout).not.toContain("no unfinished Deploy run");
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(`Deploy run 102 is ${status}`);
      expect(run.stderr).toContain(
        "1 Deploy run(s) not completed: wait until they finish, then run this block again",
      );
    });
  }

  it("stops the restore when the query fails, even after printing a page", () => {
    const run = runDeployRunCheck(COMPLETED_LISTING, true);

    expect(run.error).toBeUndefined();
    expect(run.stdout).not.toContain("no unfinished Deploy run");
    expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    expect(run.stderr).toContain("Deploy run query failed: stop and follow If you stop");
  });

  for (const [why, answer] of [
    ["an empty answer", ""],
    ["a listing of no run", "total 0"],
    ["an error body", '{"message":"Not Found","status":"404"}'],
    ["no total", "run 101 completed"],
    ["a total that is not a number", "total x\nrun 101 completed"],
    ["fewer runs than the total", "total 3\nrun 102 completed\nrun 101 completed"],
    ["more runs than the total", "total 1\nrun 102 completed\nrun 101 completed"],
    ["pages that disagree on the total", "total 2\nrun 102 completed\ntotal 3\nrun 101 completed"],
    ["a run without a status", "total 1\nrun 101"],
    ["a run id that is not a number", "total 1\nrun abc completed"],
    ["a line of another form", "total 1\nrun 101 completed\nnull"],
    ["a run listed twice", "total 2\nrun 101 completed\nrun 101 completed"],
  ] as const) {
    it(`stops the restore on ${why}`, () => {
      const run = runDeployRunCheck(answer);

      expect(run.error).toBeUndefined();
      expect(run.stdout).not.toContain("no unfinished Deploy run");
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(
        "Deploy run query gave no complete listing: stop and follow If you stop",
      );
    });
  }

  it("states why the check takes one unfiltered listing and what an unfinished run needs", () => {
    const section = logicalRestoreSection().replace(/\s+/g, " ");
    for (const step of [
      "1. Freeze deploys: `gh workflow disable Deploy`",
      "disabling the workflow does not cancel a run that started before it",
      "in one listing with no status filter, so a run cannot slip between two queries by changing status",
      "it passes only when every listed run has the status `completed`",
      "a run can leave `pending` just after the `in_progress` query has run and then match no later filter",
      "GitHub caps this list at 1,000 runs only when it is filtered, and this one is not",
      "Go on only when it prints `no unfinished Deploy run` and exits 0.",
      "gh run cancel <run id>",
      "A run whose conclusion is `action_required` has the status `completed`, so it passes.",
    ]) {
      expect(section, step).toContain(step);
    }
    for (const stale of [
      "gh run list --workflow Deploy",
      "--status",
      "gh run delete",
      "each unfinished status is queried on its own",
      "write down why it cannot deploy during the restore",
    ]) {
      expect(section, stale).not.toContain(stale);
    }
    const ticket94 = docText(`issues/${TICKET_94.replace("../../issues/", "")}`).replace(
      /\s+/g,
      " ",
    );
    expect(ticket94).not.toContain("gh run list --workflow Deploy --limit 5");
    expect(ticket94).not.toContain("queries each unfinished status");
    expect(ticket94).toContain(
      "with the deploy-freeze block of step 1 in `docs/operations/deployment.md`",
    );
    expect(ticket94).toContain("in one paginated listing with no status filter");
    const note = docText(LEARNING_NOTE).replace(/\s+/g, " ");
    expect(note).toContain("egyetlen, státuszszűrő nélküli, lapozott listából");
    expect(note).not.toContain("minden befejezetlen státuszt külön kérdez le");
  });

  it("names the repository in the listing's path and has the operator confirm the checkout's for the other gh commands", () => {
    const section = logicalRestoreSection().replace(/\s+/g, " ");
    expect(bashBlockWith("gh api --paginate")).toContain(
      `"repos/${REPOSITORY}/actions/workflows/deploy.yml/runs?per_page=100"`,
    );
    for (const step of [
      `The path names the repository explicitly, \`${REPOSITORY}\` (this repository's \`origin\` remote), so the listing reads that repository's runs whatever checkout it runs from.`,
      `check first that \`gh repo view --json nameWithOwner --jq .nameWithOwner\` prints \`${REPOSITORY}\``,
    ]) {
      expect(section, step).toContain(step);
    }
    expect(section).not.toContain("{owner}/{repo}");
  });

  it("runs the freeze block again after the dump and before the bring-back, and says what the proof assumes", () => {
    const section = logicalRestoreSection().replace(/\s+/g, " ");
    const afterDump =
      "Then run the deploy-freeze block of step 1 again: it must print `no unfinished Deploy run`. If it does not, a Deploy run may have migrated the old cluster during the dump: treat the dump as invalid, find how the run started, and take a new dump only once the block passes again.";
    const beforeBringBack =
      'Before the first run of step 1, run the deploy-freeze block of step 1 of "Take the apps off" once more: go on only when it prints `no unfinished Deploy run`. Otherwise stop before any app is given a URL, and do what the block printed.';
    for (const step of [
      afterDump,
      beforeBringBack,
      "Whether a run of a disabled workflow can still be re-run (`gh run rerun` or Re-run in the web UI) is not verified from GitHub's docs, so re-run no Deploy run during the restore, and the block is run again after the dump and before the bring-back rather than trusted once.",
      "The proof assumes the workflow was disabled first: the listing shows only that no run was unfinished when it was taken, and only the disable keeps a new run from starting after it.",
      "when a run id is listed twice (a run that starts while the pages are fetched shifts them)",
    ]) {
      expect(section, step).toContain(step);
    }
    expect(section.indexOf(afterDump)).toBeGreaterThan(section.indexOf("When `pg_dump` finishes"));
    expect(section.indexOf(afterDump)).toBeLessThan(section.indexOf("**Bring them back**"));
    expect(section.indexOf(beforeBringBack)).toBeGreaterThan(
      section.indexOf("**Bring them back**"),
    );
    expect(section.indexOf(beforeBringBack)).toBeLessThan(
      section.indexOf("1. The worker, on the machine recorded in step 2"),
    );
  });

  describe("with the documented --jq expression run on pages shaped like GitHub's", () => {
    it("renders each page as the block reads it, and the block passes when every run completed", () => {
      const listing = documentedJqListing([
        [
          3,
          [
            [12345678903, "completed"],
            [12345678902, "completed"],
          ],
        ],
        [3, [[12345678901, "completed"]]],
      ]);
      expect(listing).toBe(
        [
          "total 3",
          "run 12345678903 completed",
          "run 12345678902 completed",
          "total 3",
          "run 12345678901 completed",
        ].join("\n"),
      );

      const run = runDeployRunCheck(listing);
      expect(run.error).toBeUndefined();
      expect(run.stdout).toContain("no unfinished Deploy run");
      expect(run.stdout).toContain("AFTER rc=0");
    });

    it("stops the block on a page holding an unfinished run", () => {
      const listing = documentedJqListing([
        [
          3,
          [
            [12345678903, "completed"],
            [12345678902, "in_progress"],
          ],
        ],
        [3, [[12345678901, "completed"]]],
      ]);

      const run = runDeployRunCheck(listing);
      expect(run.error).toBeUndefined();
      expect(run.stdout).not.toContain("no unfinished Deploy run");
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain("Deploy run 12345678902 is in_progress");
    });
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

  // A block that stops on its record check exits before its `read`: the stdin the test gives it
  // must never turn that into a broken pipe, which would fail the test before its assertions.
  it("runs a block that exits before reading its stdin without a broken pipe, however long the stdin", () => {
    const run = runGuardedBash("exit 3\n", `${"x".repeat(1 << 20)}\n`);

    expect(run.error).toBeUndefined();
    expect(run.status).toBe(3);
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

    // An inherited `set -x` would trace `printf 'DATABASE_URL=%s\n' "$WORKER_URL"` with the URL and
    // its password expanded; the block turns it off before it reads the URL.
    it(`prints no part of the URL to stderr for ${name} when the parent shell set -x`, () => {
      const run = runSecretBlock(bashBlockWith(update), { xtrace: true });

      expect(run.error).toBeUndefined();
      expect(calls(run.stdout)).toContain(`CALL ${update} <${stdin}>`);
      expect(run.stderr).toContain("+ set +x");
      expect(run.stderr).not.toContain("s3cret");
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
      "The operator's own sessions, for this count and for the session query after the start, run on the **check URL**, built from the target record chosen in the Neon console before the dump was loaded",
      "never from the URL the worker is given: `postgresql://<role>@<recorded host>/<recorded database>?sslmode=verify-full&sslrootcert=system`",
      "It carries no `application_name`, so psql labels its sessions `psql`, never the run's name.",
      "The block compares the host and the database (the path after the host) of the URL you type with the target record and stops before any secret update on any difference: a worker URL that authenticates on the wrong database would otherwise pass every check below that it alone defines.",
      "The query also returns no row when the check URL reaches another database than the recorded one, even one where the worker's session carries this run's name",
      "`inet_server_addr()` is not compared: behind Neon's proxy it is expected to return the compute's internal address, which the record does not hold (not verified).",
      "As long as your own sessions are opened with a URL without the name (as above), a leftover session (your own psql, a session of an earlier run) carries another name or none, and a worker connected to another database does not show here, so a row is the worker this run started, on this database.",
      "On a re-run whose `fly secrets deploy` failed while the machine shows `started`, the worker carries the name of the last run whose `fly secrets deploy` succeeded, not this run's: run the session query below with that name, or run the block again with a new name and `PAST_NO_RETURN='yes'`.",
      "run the block again with the same cluster URL, a new `application_name` and `PAST_NO_RETURN='yes'`",
      "If the worker's `DATABASE_URL` is left as it was (only `fly machine start`), it carries no name of this run: rely on the log and `/health` checks there.",
    ]) {
      expect(section, step).toContain(step);
    }
    for (const doc of DOCS) {
      expect(docText(doc), doc).toContain(TARGET_RECORD);
    }
    const note = docText(LEARNING_NOTE);
    expect(note.replace(/\s+/g, " ")).toContain(
      "A céladatbázist nem a worker URL-je adja: a dump visszatöltése előtt az operátor feljegyzi a cél hostját és adatbázisnevét",
    );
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

/** A query value other than the allowed ones: a weaker `sslmode` would drop TLS. */
const BAD_VALUE =
  "the URL's query gives sslmode, channel_binding, application_name or connect_timeout a value not allowed: stop";
const DB_PATH = "the URL's database holds a / or @: stop";
/** Values each allowed query parameter may take, which the bring-back blocks pass on. */
const ALLOWED_VALUE_QUERIES = [
  "sslmode=verify-ca",
  "sslmode=verify-full&channel_binding=prefer",
  "application_name=ticketarena-worker_1.a&connect_timeout=5",
] as const;

/**
 * URLs a bring-back block must stop on for a query value, a second `?`, or an authority read the
 * way libpq and `pg` read it: up to the first `/`, so an `@` past it is in the path. `url` builds a
 * URL with `secret` as its password.
 */
function valueAndAuthorityStops(
  url: (host: string, rest?: string) => string,
  wrongHost: string,
  secret: string,
): (readonly [string, string, string])[] {
  return [
    ...[
      "sslmode=disable",
      "sslmode=prefer",
      "sslmode=allow",
      "sslmode=",
      "channel_binding=disable",
      "application_name=",
      "application_name=a%20b",
      "application_name=a@b",
      "connect_timeout=10s",
      "connect_timeout=",
    ].map(
      (parameter) =>
        [
          `a query carrying ${parameter}`,
          url(RECORD_HOST, `/${RECORD_DB}?${parameter}`),
          BAD_VALUE,
        ] as const,
    ),
    ...[
      `/${RECORD_DB}?sslmode=require?host=old-cluster.example.test`,
      `/${RECORD_DB}?application_name=a?b`,
    ].map(
      (rest) =>
        [`a second ? (${rest})`, url(RECORD_HOST, rest), "the URL holds a second ?: stop"] as const,
    ),
    // libpq and `pg` end the authority at its first `/`: an `@` past it is in the path, so the
    // host is the one before it, whatever the path repeats.
    [
      "a path that repeats the record after an @, with no userinfo",
      `postgresql://old-cluster.example.test/x@${RECORD_HOST}/${RECORD_DB}`,
      wrongHost,
    ],
    [
      "a path that repeats the record after an @, with userinfo",
      url("old-cluster.example.test", `/x@${RECORD_HOST}/${RECORD_DB}`),
      wrongHost,
    ],
    [
      "a password holding a raw / and a :",
      `postgresql://app:pa/${secret}@${RECORD_HOST}/${RECORD_DB}`,
      "the URL's port is not 5432: stop",
    ],
    ["a user holding a raw /", `postgresql://ap/${secret}@${RECORD_HOST}/${RECORD_DB}`, wrongHost],
    [
      "a database holding an @",
      url(RECORD_HOST, `/${RECORD_DB}@old-cluster.example.test`),
      DB_PATH,
    ],
    ["a database holding a /", url(RECORD_HOST, `/${RECORD_DB}/x`), DB_PATH],
  ];
}

describe("the bring-back blocks' check of the URL against the target record", () => {
  const SECRET = "s3cret";
  /** The recorded host's `-pooler` form, as Neon names the pooled endpoint. */
  const POOLER_HOST = "new-cluster-pooler.example.test";
  const url = (host: string, rest = `/${RECORD_DB}`) => `postgresql://app:${SECRET}@${host}${rest}`;

  /** The URL must reach neither a CLI's argv nor anything the block prints. */
  function expectUrlKeptOut(run: { stdout: string; stderr: string }) {
    expect(run.stdout).not.toContain(SECRET);
    expect(run.stderr).not.toContain(SECRET);
  }

  for (const { name, update, stdin } of SECRET_UPDATES) {
    const updateCall = (typed: string) => `CALL ${update} <${stdin.replace(SECRET_URL, typed)}>`;
    const made = (stdout: string) => calls(stdout).filter((line) => !line.startsWith("CALL cd "));

    it(`runs ${name}'s update for a URL with the recorded host and database, past a port, a query and a password holding @`, () => {
      const typed = `postgresql://app:p@ss:${SECRET}@${RECORD_HOST}:5432/${RECORD_DB}?sslmode=require&application_name=ticketarena-worker-20270106T101500Z`;
      const run = runSecretBlock(bashBlockWith(update), { input: `${typed}\n` });

      expect(run.error).toBeUndefined();
      expect(made(run.stdout)[0]).toBe(updateCall(typed));
      expect(run.stdout).toContain("AFTER rc=0 urls=unset,unset,unset");
      expect(run.stderr).not.toContain(SECRET);
    });

    const wrongHost = update.startsWith("vercel")
      ? "the URL's host is neither RECORD_HOST nor its -pooler form: stop"
      : "the URL's host is not RECORD_HOST: stop";
    for (const [why, typed, message] of [
      ["another host", url("old-cluster.example.test"), wrongHost],
      ["a host that only starts with the recorded one", url(`${RECORD_HOST}.evil.test`), wrongHost],
      [
        "another database",
        url(RECORD_HOST, "/neondb?sslmode=require"),
        "the URL's database is not RECORD_DB: stop",
      ],
      [
        "no database",
        url(RECORD_HOST, "?sslmode=require"),
        "the URL's database is not RECORD_DB: stop",
      ],
    ] as const) {
      it(`stops ${name}'s block before any CLI on ${why}, naming what differs and never the URL`, () => {
        const run = runSecretBlock(bashBlockWith(update), { input: `${typed}\n` });

        expect(run.error).toBeUndefined();
        expect(made(run.stdout)).toEqual([]);
        expect(run.stdout).toMatch(/AFTER rc=[1-9]\d* urls=unset,unset,unset/);
        expect(run.stderr).toContain(message);
        expect(run.stderr).toContain("nothing was changed");
        expectUrlKeptOut(run);
      });
    }

    it(`runs ${name}'s update for a query of only the allowed parameters, as Neon's console writes it`, () => {
      const typed = url(
        RECORD_HOST,
        `/${RECORD_DB}?sslmode=require&channel_binding=require&connect_timeout=10&application_name=ticketarena-worker-20270106T101500Z`,
      );
      const run = runSecretBlock(bashBlockWith(update), { input: `${typed}\n` });

      expect(run.error).toBeUndefined();
      expect(made(run.stdout)[0]).toBe(updateCall(typed));
      expect(run.stdout).toContain("AFTER rc=0 urls=unset,unset,unset");
    });

    it(`runs ${name}'s update for each allowed value of sslmode, channel_binding, application_name and connect_timeout`, () => {
      for (const query of ALLOWED_VALUE_QUERIES) {
        const typed = url(RECORD_HOST, `/${RECORD_DB}?${query}`);
        const run = runSecretBlock(bashBlockWith(update), { input: `${typed}\n` });

        expect(run.error, query).toBeUndefined();
        expect(made(run.stdout)[0], query).toBe(updateCall(typed));
        expect(run.stdout, query).toContain("AFTER rc=0 urls=unset,unset,unset");
      }
    });

    // libpq lets a query parameter override the target the authority and path name, so a URL whose
    // host and database match the record could still reach another server, database or role.
    const NOT_ALLOWED =
      "the URL's query holds a parameter other than sslmode, channel_binding, application_name and connect_timeout: stop";
    for (const [why, typed, message] of [
      ...[
        "host=old-cluster.example.test",
        "hostaddr=192.0.2.1",
        "port=6543",
        "dbname=neondb",
        "user=postgres",
        "service=old",
        "options=-csearch_path%3Dother",
        "target_session_attrs=any",
        "passfile=/tmp/pgpass",
        "sslrootcert=/tmp/root.crt",
        "HOST=old-cluster.example.test",
        "%68ost=old-cluster.example.test",
        "sslmode",
      ].map(
        (parameter) =>
          [
            `a query carrying ${parameter}`,
            url(RECORD_HOST, `/${RECORD_DB}?sslmode=require&${parameter}`),
            NOT_ALLOWED,
          ] as const,
      ),
      [
        "an empty query parameter",
        url(RECORD_HOST, `/${RECORD_DB}?sslmode=require&&channel_binding=require`),
        NOT_ALLOWED,
      ],
      [
        "a repeated parameter",
        url(RECORD_HOST, `/${RECORD_DB}?sslmode=require&sslmode=verify-full`),
        "the URL's query repeats a parameter: stop",
      ],
      ...valueAndAuthorityStops(url, wrongHost, SECRET),
      [
        "several hosts",
        url(`${RECORD_HOST},old-cluster.example.test`),
        "the URL names more than one host: stop",
      ],
      [
        "several hosts with ports",
        url(`${RECORD_HOST}:5432,old-cluster.example.test:5432`),
        "the URL names more than one host: stop",
      ],
      ["a port other than 5432", url(`${RECORD_HOST}:6543`), "the URL's port is not 5432: stop"],
      [
        "a query that repeats the record after an @",
        url("old-cluster.example.test", `/neondb?application_name=@${RECORD_HOST}/${RECORD_DB}`),
        update.startsWith("vercel")
          ? "the URL's host is neither RECORD_HOST nor its -pooler form: stop"
          : "the URL's host is not RECORD_HOST: stop",
      ],
      [
        "a fragment",
        url("old-cluster.example.test", `#@${RECORD_HOST}/${RECORD_DB}`),
        "the URL holds a #: stop",
      ],
    ] as const) {
      it(`stops ${name}'s block before any CLI on ${why}`, () => {
        const run = runSecretBlock(bashBlockWith(update), { input: `${typed}\n` });

        expect(run.error).toBeUndefined();
        expect(made(run.stdout)).toEqual([]);
        expect(run.stdout).toMatch(/AFTER rc=[1-9]\d* urls=unset,unset,unset/);
        expect(run.stderr).toContain(message);
        expect(run.stderr).toContain("nothing was changed");
        expectUrlKeptOut(run);
      });
    }

    for (const [why, record] of [
      ["the host left as its placeholder", { recordHost: null }],
      ["the database left as its placeholder", { recordDb: null }],
      ["an empty host", { recordHost: "" }],
      ["an empty database", { recordDb: "" }],
    ] as const) {
      it(`stops ${name}'s block before it reads the URL with ${why}`, () => {
        const run = runSecretBlock(bashBlockWith(update), record);

        expect(run.error).toBeUndefined();
        expect(made(run.stdout)).toEqual([]);
        expect(run.stdout).toMatch(/AFTER rc=[1-9]\d* urls=unset,unset,unset/);
        expect(run.stderr).toContain("RECORD_HOST or RECORD_DB is empty or a placeholder: stop");
        expect(run.stderr).not.toContain("no URL read");
        expectUrlKeptOut(run);
      });
    }

    if (update.startsWith("vercel")) {
      it(`accepts the recorded host's -pooler form for ${name}`, () => {
        const typed = url(POOLER_HOST, `/${RECORD_DB}?sslmode=require`);
        const run = runSecretBlock(bashBlockWith(update), { input: `${typed}\n` });

        expect(run.error).toBeUndefined();
        expect(made(run.stdout)[0]).toBe(updateCall(typed));
        expect(run.stdout).toContain("AFTER rc=0 urls=unset,unset,unset");
      });

      it(`still stops ${name}'s block on a -pooler host of another endpoint`, () => {
        const run = runSecretBlock(bashBlockWith(update), {
          input: `${url("other-pooler.example.test")}\n`,
        });

        expect(made(run.stdout)).toEqual([]);
        expect(run.stderr).toContain(
          "the URL's host is neither RECORD_HOST nor its -pooler form: stop",
        );
        expectUrlKeptOut(run);
      });
    } else {
      it(`refuses the -pooler host for ${name}, which takes the direct URL`, () => {
        const run = runSecretBlock(bashBlockWith(update), { input: `${url(POOLER_HOST)}\n` });

        expect(made(run.stdout)).toEqual([]);
        expect(run.stderr).toContain("the URL's host is not RECORD_HOST: stop");
        expectUrlKeptOut(run);
      });
    }
  }
});

describe("the bring-back blocks' check of the URL's scheme and characters", () => {
  const SECRET = "s3cret";

  /** The URL must reach neither a CLI's argv nor anything the block prints. */
  function expectUrlKeptOut(run: { stdout: string; stderr: string }) {
    expect(run.stdout).not.toContain(SECRET);
    expect(run.stderr).not.toContain(SECRET);
  }

  for (const { name, update, stdin } of SECRET_UPDATES) {
    const updateCall = (typed: string) => `CALL ${update} <${stdin.replace(SECRET_URL, typed)}>`;
    const made = (stdout: string) => calls(stdout).filter((line) => !line.startsWith("CALL cd "));

    it(`runs ${name}'s update for a URL starting postgres://`, () => {
      const typed = `postgres://app:${SECRET}@${RECORD_HOST}/${RECORD_DB}?sslmode=require`;
      const run = runSecretBlock(bashBlockWith(update), { input: `${typed}\n` });

      expect(run.error).toBeUndefined();
      expect(made(run.stdout)[0]).toBe(updateCall(typed));
      expect(run.stdout).toContain("AFTER rc=0 urls=unset,unset,unset");
    });

    // libpq, `pg` and the block's own parsing each read a scheme, a backslash or a control
    // character in their own way, so the block refuses them before it parses anything.
    const NO_SCHEME = "the URL does not start with postgresql:// or postgres://: stop";
    const CONTROL = "the URL holds a backslash or a control character: stop";
    for (const [why, typed, message] of [
      [
        "another scheme and a backslash",
        `http://old\\x:${SECRET}@${RECORD_HOST}/${RECORD_DB}`,
        CONTROL,
      ],
      ["a tab inside ://", `postgresql:/\t/app:${SECRET}@${RECORD_HOST}/${RECORD_DB}`, CONTROL],
      [
        "another control character",
        `postgresql://app:${SECRET}\x01@${RECORD_HOST}/${RECORD_DB}`,
        CONTROL,
      ],
      ["a DEL", `postgresql://app:${SECRET}\x7f@${RECORD_HOST}/${RECORD_DB}`, CONTROL],
      [
        "a backslash in the password",
        `postgresql://app:pa\\${SECRET}@${RECORD_HOST}/${RECORD_DB}`,
        CONTROL,
      ],
      ["an uppercase scheme", `POSTGRESQL://app:${SECRET}@${RECORD_HOST}/${RECORD_DB}`, NO_SCHEME],
      ["a mixed-case scheme", `Postgres://app:${SECRET}@${RECORD_HOST}/${RECORD_DB}`, NO_SCHEME],
      ["another scheme", `http://app:${SECRET}@${RECORD_HOST}/${RECORD_DB}`, NO_SCHEME],
      ["a missing scheme", `app:${SECRET}@${RECORD_HOST}/${RECORD_DB}`, NO_SCHEME],
      ["a scheme-relative URL", `//app:${SECRET}@${RECORD_HOST}/${RECORD_DB}`, NO_SCHEME],
      [
        "a scheme past a leading character",
        `xpostgresql://app:${SECRET}@${RECORD_HOST}/${RECORD_DB}`,
        NO_SCHEME,
      ],
    ] as const) {
      it(`stops ${name}'s block before it parses the URL on ${why}, never printing it`, () => {
        const run = runSecretBlock(bashBlockWith(update), { input: `${typed}\n` });

        expect(run.error).toBeUndefined();
        expect(made(run.stdout)).toEqual([]);
        expect(run.stdout).toMatch(/AFTER rc=[1-9]\d* urls=unset,unset,unset/);
        expect(run.stderr).toContain(message);
        expect(run.stderr).toContain("nothing was changed");
        expect(run.stdout + run.stderr).not.toContain(typed);
        expectUrlKeptOut(run);
      });
    }

    it(`refuses ${name}'s URL by scheme and characters before it splits it`, () => {
      const block = bashBlockWith(update);
      const check = block.indexOf("[[:cntrl:]]");
      const scheme = block.indexOf("postgresql://*|postgres://*)");
      expect(check).toBeGreaterThan(block.indexOf("read -rs"));
      expect(scheme).toBeGreaterThan(check);
      expect(scheme).toBeLessThan(block.indexOf("base=${"));
      expect(block).toContain("*\\\\*");
    });
  }
});

describe("the bring-back blocks' check of the target record's own characters", () => {
  const cases = SECRET_UPDATES.flatMap(({ name, update }) =>
    RECORD_BAD_CHARACTERS.flatMap((bad) => [
      {
        name,
        update,
        bad,
        field: "RECORD_HOST",
        record: { recordHost: `new${bad}cluster.example.test` },
      },
      { name, update, bad, field: "RECORD_DB", record: { recordDb: `ticket${bad}arena` } },
    ]),
  );
  for (const { name, update, bad, field, record } of cases) {
    it(`stops ${name}'s block before it reads the URL with ${JSON.stringify(bad)} in ${field}`, () => {
      const run = runSecretBlock(bashBlockWith(update), record);

      expect(run.error).toBeUndefined();
      expect(calls(run.stdout).filter((line) => !line.startsWith("CALL cd "))).toEqual([]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d* urls=unset,unset,unset/);
      expect(run.stderr).toContain(
        "RECORD_HOST or RECORD_DB holds a character a URL reads differently: stop",
      );
      expect(run.stderr).not.toContain("no URL read");
    });
  }
});

// The restore's runbooks and the operator's checks run psql on the target record, never on a typed
// URL: one documented block builds psql's URL from the record, drops every inherited libpq
// variable, and runs nothing before psql reports the recorded database.
const RECORD_PSQL_HEADING = "#### Running psql on the recorded target";
const RECORD_PSQL_LINK = "../operations/deployment.md#running-psql-on-the-recorded-target";
const RECORD_PSQL_PLACEHOLDERS = {
  host: "<recorded host>",
  database: "<recorded database>",
  role: "<role>",
  step: "<dump, restore, 3, 4, session or old-password>",
  dumpDir: "<dump directory>",
  dumpFile: "<dump file>",
} as const;
/** TLS that checks the server's certificate and name, not only encryption as `sslmode=require`. */
const RECORD_PSQL_TLS = "sslmode=verify-full&sslrootcert=system";
const RECORD_PSQL_URL = `DATABASE_URL="postgresql://$DB_ROLE@$RECORD_HOST/$RECORD_DB?${RECORD_PSQL_TLS}"`;
const RECORD_PSQL_TLS_PROSE = [
  "psql's URL asks for `sslmode=verify-full&sslrootcert=system`: libpq then checks that the server's certificate is signed by a CA the system trusts and names the recorded host, where `sslmode=require` encrypts but accepts any certificate.",
  "`sslrootcert=system` needs psql, pg_dump, pg_restore and libpq 16 or newer (`psql --version`, `pg_dump --version`, `pg_restore --version`); an older libpq takes `system` for a file name, finds no such file and refuses to connect, so the block stops at the probe.",
  "With an older one, replace `sslrootcert=system` in the block with the path of the system's CA bundle, keeping `sslmode=verify-full`: `sslrootcert=/etc/ssl/certs/ca-certificates.crt` on Debian and Ubuntu, `sslrootcert=/etc/pki/tls/certs/ca-bundle.crt` on Fedora and RHEL.",
  "The limit: the check proves that the server holds a certificate for the recorded host; that the recorded host is the right one rests on the record's own check against the Neon console.",
] as const;
const DATABASE_PROBE = `psql "$DATABASE_URL" -X -A -t -v ON_ERROR_STOP=1 -c 'SELECT current_database()'`;
/** The dump and the load, with conservative flags; not verified against Neon. */
const DUMP_COMMAND = `pg_dump --format=custom --no-owner --no-privileges --file="$DUMP_FILE" --dbname="$DATABASE_URL"`;
const RESTORE_COMMAND = `pg_restore --no-owner --no-privileges --exit-on-error --single-transaction --dbname="$DATABASE_URL" -- "$DUMP_FILE"`;
/** libpq settings an operator's shell could hold that would steer a psql left to inherit them. */
const MISLEADING_LIBPQ = {
  PGHOST: "runbook-wrong-host.invalid",
  PGHOSTADDR: "not-an-address",
  PGPORT: "6543",
  PGDATABASE: "runbook_wrong_database",
  PGUSER: "runbook_wrong_user",
  PGSERVICE: "runbook-wrong-service",
  PGSERVICEFILE: "/nonexistent/pg_service.conf",
  PGOPTIONS: "-c search_path=runbook_wrong",
  PGSYSCONFDIR: "/nonexistent",
  PGTARGETSESSIONATTRS: "standby",
  PGPASSWORD: "inherited-wrong-password",
} as const;

function recordPsqlBlock(): string {
  const raw = readFileSync(resolve(repoRoot, DEPLOYMENT_DOC), "utf8");
  const section = raw.slice(raw.indexOf(RECORD_PSQL_HEADING));
  expect(raw.indexOf(RECORD_PSQL_HEADING), RECORD_PSQL_HEADING).toBeGreaterThan(-1);
  return /```bash\n([\s\S]*?)```/.exec(section)?.[1] ?? "";
}

/** The line of the record-bound block that names WSL's interop registration. */
const WSL_INTEROP_LINE = "wsl_interop='/proc/sys/fs/binfmt_misc/WSLInterop'";
/** A WSLInterop path that never exists, so a WSL host running the tests does not decide them. */
const NO_WSL_INTEROP = "/nonexistent/ticketarena-test/WSLInterop";

/**
 * Fills the block's placeholders. The WSLInterop path, which a test cannot create at its real
 * place, is always replaced: by `wslInterop`, or by a path that does not exist.
 */
function fillRecordPsql(
  block: string,
  values: {
    host?: string | null;
    database?: string | null;
    role?: string | null;
    step?: string;
    dumpDir?: string | null;
    dumpFile?: string | null;
    wslInterop?: string | undefined;
  },
): string {
  let filled = block;
  for (const key of ["host", "database", "role", "step", "dumpDir", "dumpFile"] as const) {
    const value = values[key];
    if (value !== null && value !== undefined) {
      filled = filled.replaceAll(`'${RECORD_PSQL_PLACEHOLDERS[key]}'`, `'${value}'`);
    }
  }
  expect(filled, WSL_INTEROP_LINE).toContain(WSL_INTEROP_LINE);
  return filled.replace(
    WSL_INTEROP_LINE,
    `wsl_interop=${shellQuoted(values.wslInterop ?? NO_WSL_INTEROP)}`,
  );
}

const libpqExports = (env: Readonly<Record<string, string>>) =>
  Object.entries(env)
    .map(([name, value]) => `export ${name}='${value.replaceAll("'", "'\\''")}'`)
    .join("\n");

/**
 * The record-bound block filled with the fixture's record. The fixture's Postgres has no TLS, so
 * the block's TLS settings become `sslmode=disable`; off the compose endpoint the record holds no
 * port, so the fixture's port is appended to the host in the URL the block builds. The dump's
 * directory and file are named as bash names them, since the block takes only paths starting with
 * `/`.
 */
function fixtureRecordBlock(
  fixture: PgTarget,
  onCompose: boolean,
  step: string,
  dumpPath?: string,
): string {
  const path =
    dumpPath === undefined
      ? {}
      : { [step === "dump" ? "dumpDir" : "dumpFile"]: bashPath(dumpPath) };
  const filled = fillRecordPsql(recordPsqlBlock(), {
    host: onCompose ? "localhost" : fixture.host,
    database: fixture.database,
    role: fixture.user,
    step,
    ...path,
  }).replace(`?${RECORD_PSQL_TLS}`, "?sslmode=disable");
  return onCompose ? filled : filled.replace("@$RECORD_HOST/", `@$RECORD_HOST:${fixture.port}/`);
}

/**
 * The tools a step of the record-bound block runs that the host lacks. Probed only off the compose
 * endpoint: on it the tools run in the container, and the host's are never asked.
 */
function missingHostTools(step: string): string[] {
  const tools = step === "dump" || step === "restore" ? ["psql", `pg_${step}`] : ["psql"];
  return tools.filter((tool) => spawnSync(tool, ["--version"], { encoding: "utf8" }).status !== 0);
}

/**
 * How the record-bound block's psql stub answers the old password on an endpoint, as psql's default
 * error prints it: with no SQLSTATE. `refused` is the server's refusal of the password for the
 * block's role `app` (Postgres gives the same text for a role that does not exist); every other
 * answer must stop the block. `another FATAL error` is any server error other than the refusal,
 * `a 28P01 inside a role name` a message holding the SQLSTATE's digits in a name, and
 * `a localized refusal` the refusal in another language (`lc_messages`), which the block cannot
 * tell from another error. `refused by Neon's proxy` is the refusal Neon's TCP proxy sends for a
 * wrong SCRAM password (`AuthError::PasswordFailed` in neon's `proxy/src/auth/mod.rs`, as an
 * `ERROR` with the role in single quotes); its other-role and role-prefix forms must stop.
 */
const OLD_ANSWERS = {
  refused:
    'psql: error: connection to server at "endpoint" (192.0.2.1), port 5432 failed: FATAL:  password authentication failed for user "app"',
  "refused by Neon's proxy":
    "psql: error: connection to server at \"endpoint\" (192.0.2.1), port 5432 failed: ERROR:  password authentication failed for user 'app'",
  "Neon's proxy refusing another role":
    "psql: error: connection to server at \"endpoint\" (192.0.2.1), port 5432 failed: ERROR:  password authentication failed for user 'other'",
  "Neon's proxy refusing a role that only starts with the block's":
    "psql: error: connection to server at \"endpoint\" (192.0.2.1), port 5432 failed: ERROR:  password authentication failed for user 'app28P01'",
  "another FATAL error":
    'psql: error: connection to server at "endpoint" (192.0.2.1), port 5432 failed: FATAL:  role "app" does not exist',
  "a 28P01 inside a role name":
    'psql: error: connection to server at "endpoint" (192.0.2.1), port 5432 failed: FATAL:  too many connections for role "app28P01"',
  "a localized refusal":
    'psql: error: connection to server at "endpoint" (192.0.2.1), port 5432 failed: FATAL:  Passwort-Authentifizierung für Benutzer »app« fehlgeschlagen',
  "a host name that does not resolve":
    'psql: error: could not translate host name "endpoint" to address: Name or service not known',
  "a TLS error":
    'psql: error: connection to server at "endpoint" (192.0.2.1), port 5432 failed: server certificate for "other.example.test" does not match host name "endpoint"',
} as const;
type OldAnswer = keyof typeof OLD_ANSWERS | "accept";
/** The answers that count as the server refusing the old password for the block's role. */
const REFUSALS: ReadonlyArray<keyof typeof OLD_ANSWERS> = ["refused", "refused by Neon's proxy"];
const OTHER_FAILURES = (Object.keys(OLD_ANSWERS) as Array<keyof typeof OLD_ANSWERS>).filter(
  (answer) => !REFUSALS.includes(answer),
);

/** The bash function `name` that answers a psql given the old password as `answer` says. */
function oldAnswerStub(name: string, answer: OldAnswer): string {
  return answer === "accept"
    ? `${name}() { echo 1; return 0; }`
    : `${name}() { echo ${shellQuoted(OLD_ANSWERS[answer])} >&2; return 2; }`;
}

/**
 * Each endpoint of step 4's old-password check: the stub option that sets its answer to the old
 * password, how many probes run before the block stops when the new password fails there, and
 * what it prints then.
 */
const OLD_PASSWORD_ENDPOINTS = [
  {
    endpoint: "direct",
    answer: "directOld",
    probesBeforeStop: 1,
    newFails: "psql could not reach the record: stop, nothing was changed",
  },
  {
    endpoint: "pooled",
    answer: "pooledOld",
    probesBeforeStop: 2,
    newFails: "the new password does not connect on the pooled endpoint: stop",
  },
] as const;

/**
 * The path each of `dump` and `restore` takes: the block's variable, the field of
 * `fillRecordPsql`, what follows a directory to make the path, and the message for a directory
 * that does not exist.
 */
const DUMP_PATH_MODES = [
  {
    mode: "dump",
    name: "DUMP_DIR",
    field: "dumpDir",
    file: "",
    missing: "is not an existing directory",
  },
  {
    mode: "restore",
    name: "DUMP_FILE",
    field: "dumpFile",
    file: "/identity.dump",
    missing: "is not in an existing directory",
  },
] as const;

/**
 * A link at `link` to the directory `target`: a junction on Windows, which needs no privilege
 * and which Git Bash's `pwd -P` resolves like a symlink.
 */
function linkDirectory(target: string, link: string): void {
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

/** Removes the link itself, never what it points to. */
function unlinkDirectory(link: string): void {
  if (process.platform === "win32") {
    rmdirSync(link);
  } else {
    unlinkSync(link);
  }
}

/**
 * A link at `link` to the file `target` where the platform makes one without a privilege: a
 * symbolic link on Linux and macOS, and on Windows, where a file symlink needs one, a junction to
 * the file's directory, which Git Bash's `[ -L ]` also takes for a link.
 */
function linkFile(target: string, link: string): void {
  if (process.platform === "win32") {
    symlinkSync(join(target, ".."), link, "junction");
  } else {
    symlinkSync(target, link, "file");
  }
}

/**
 * What the record-bound block's pg_dump stub leaves at the path its `--file=` argument `arg` names:
 * a file by default, a directory, or the link at `link`, moved there.
 */
function dumpWriteCommand(dumpAs: "directory" | { link: string } | undefined): string {
  if (dumpAs === undefined) {
    return `echo dumped > "\${arg#--file=}"`;
  }
  return dumpAs === "directory"
    ? `/usr/bin/mkdir "\${arg#--file=}"`
    : `/usr/bin/mv '${bashPath(dumpAs.link)}' "\${arg#--file=}"`;
}

/** Single-quotes `text` for bash, as the block quotes the cleanup command's paths. */
const shellQuoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/**
 * The dump at `file` is readable by its owner alone, and so is its directory. Git Bash maps no
 * POSIX mode onto NTFS, so the modes are checked where they exist; the umask the stubbed pg_dump
 * reports is checked on every platform.
 */
function expectPrivateDump(file: string): void {
  if (process.platform === "win32") {
    return;
  }
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(join(file, "..")).mode & 0o777).toBe(0o700);
}

/** Makes `unameScript` hand `uname` to the system's own. */
const REAL_UNAME = "real";

/**
 * The system's own `uname`, looked up while PATH is still this process's: the guard PATH holds
 * only stubs. `/bin/uname` where the lookup finds nothing.
 */
const SYSTEM_UNAME = (() => {
  const found = spawnSync(BASH, ["-c", "command -v uname"], { encoding: "utf8" });
  const path = found.status === 0 ? found.stdout.trim() : "";
  return path.startsWith("/") ? path : "/bin/uname";
})();

/** Whether the host is WSL, told as the block tells it: the real `uname -r` names Microsoft. */
const HOST_IS_WSL = /[Mm]icrosoft/.test(
  spawnSync(BASH, ["-c", `${shellQuoted(SYSTEM_UNAME)} -r`], { encoding: "utf8" }).stdout,
);

/**
 * Where `dump` refuses the host itself: the real pg_dump and pg_restore run puts a `uname` answering
 * Linux ahead on PATH there.
 */
const HOST_REFUSES_DUMP = process.platform === "win32" || HOST_IS_WSL;

/** Exports `WSL_DISTRO_NAME` as WSL does, or nothing: the guard bash inherits none. */
const wslDistroExport = (name: string | undefined) =>
  name === undefined ? "" : `export WSL_DISTRO_NAME=${shellQuoted(name)}`;

/** A Linux kernel release that names no WSL. */
const LINUX_RELEASE = "6.1.0-28-amd64";
/** What `uname -r` prints under WSL 2 and WSL 1. */
const WSL_RELEASES = ["5.15.153.1-microsoft-standard-WSL2", "4.4.0-19041-Microsoft"];

/**
 * What the stubbed `ls --version` answers: GNU coreutils' first line (`gnu`, the default, so the
 * host's own `ls`, uutils' on Ubuntu 25.10 say, decides no stubbed test), BusyBox's banner
 * (`busybox`), uutils coreutils' first line, as Ubuntu 25.10 ships it (`uutils`), or a failure with
 * no output (`fail`). A stubbed Darwin never asks.
 */
type LsVersion = "gnu" | "busybox" | "uutils" | "fail";
/** The first line the stubbed `ls --version` prints by default. */
const STUB_GNU_LS_VERSION = "ls (GNU coreutils) 9.4";

/** The `uname -s` the stubbed block sees by default: the host's own family, Darwin or Linux. */
const HOST_UNAME = process.platform === "darwin" ? "Darwin" : "Linux";

/**
 * The executable `uname` a block finds on PATH: the block runs `command uname`, which skips shell
 * functions, so the stub is a script. It prints `answer` (default `HOST_UNAME`) for `-s` and `release`
 * for `-r`, fails
 * when `answer` is `null` and on `-r` when `release` is, and hands over to the system's own with
 * `REAL_UNAME`.
 */
function unameScript(
  answer: string | null = HOST_UNAME,
  release: string | null = LINUX_RELEASE,
): string {
  if (answer === null) {
    return "#!/bin/sh\nexit 1\n";
  }
  if (answer === REAL_UNAME) {
    return `#!/bin/sh\nexec ${shellQuoted(SYSTEM_UNAME)} "$@"\n`;
  }
  const onRelease = release === null ? "exit 1" : `echo ${shellQuoted(release)}`;
  return `#!/bin/sh\ncase "$1" in -r) ${onRelease} ;; *) echo ${shellQuoted(answer)} ;; esac\n`;
}

/**
 * The system's own `stat`, looked up as `SYSTEM_UNAME` is: the stubbed `ls` takes a listing's mode
 * from it, GNU's `-c %A` or BSD's `-f %Sp`, so the host's `ls` flavour never shapes a listing.
 */
const SYSTEM_STAT = (() => {
  const found = spawnSync(BASH, ["-c", "command -v stat"], { encoding: "utf8" });
  const path = found.status === 0 ? found.stdout.trim() : "";
  return path.startsWith("/") ? path : "/usr/bin/stat";
})();

/** What the dump block lists with `ls -ld`: `DUMP_DIR`, the directory it made, and the dump. */

/** An `ls -le` ACL entry line that grants something. */
const ALLOW_ENTRY = " 0: group:everyone allow list,search,read,file_inherit,directory_inherit";
/** The deny-only entry macOS puts on every home directory, which grants no one anything. */
const HOME_DENY_ENTRY = " 0: group:everyone deny delete";
type AclTarget = "DUMP_DIR" | "directory" | "dump";

/**
 * The executable `ls` a block finds on PATH (it runs `command ls`). `--version` answers as
 * `lsVersion` says. A listing reports the path it listed to stderr as `LS <path>`, prints one line
 * whose first field is the entry's real mode, read with the system's `stat` (it fails where the
 * entry does not exist), and where that path is `aclOn` (told by the names the block uses:
 * `identity.dump`, `ticketarena-dump.*`, anything else for `DUMP_DIR`) marks an ACL: for `ls -ld`,
 * as GNU does, with a `+` after the mode; for `ls -lde`, as macOS does, with an ACL entry line
 * after the first. `ls -lde` is macOS's own `/bin/ls` on macOS, never a GNU `ls` first on the
 * host's PATH, and is emulated with the `ls -ld` line elsewhere.
 * `xattr` puts macOS's `@` for extended attributes after the mode of every listing, which in an
 * `ls -ld` listing takes the place of the ACL's `+`, as on macOS. `noE` makes `ls -lde` fail as GNU
 * `ls` does, which has no `-e`. `aclAbove` marks an ACL on that one path as well, a directory above
 * `DUMP_DIR`, which the names alone would take for `DUMP_DIR`. `aclEntries` are the ACL entry lines
 * `ls -lde` prints under a marked entry, by default one `allow` entry.
 */
function lsScript(
  aclOn: AclTarget | undefined,
  {
    lsVersion = "gnu",
    xattr = false,
    noE = false,
    aclAbove = "",
    aclEntries = [ALLOW_ENTRY],
  }: {
    lsVersion?: LsVersion | undefined;
    xattr?: boolean | undefined;
    noE?: boolean | undefined;
    aclAbove?: string | undefined;
    aclEntries?: readonly string[] | undefined;
  } = {},
): string {
  const stat = shellQuoted(SYSTEM_STAT);
  const versionAnswer = {
    gnu: `echo ${shellQuoted(STUB_GNU_LS_VERSION)}; exit 0`,
    busybox: "echo 'BusyBox v1.36.1 (2024-06-10 07:11:47 UTC) multi-call binary.'; exit 0",
    uutils: "echo 'ls (uutils coreutils) 0.2.2'; exit 0",
    fail: "exit 1",
  }[lsVersion];
  const modeLine = [
    `mode=$(${stat} -c %A -- "$last" 2>/dev/null || ${stat} -f %Sp -- "$last") || exit $?`,
    'out="$mode 1 owner group 0 Jan 1 00:00 $last"',
  ].join("; ");
  const longEntries =
    process.platform === "darwin" ? `out=$(/bin/ls -lde -- "$last") || exit $?` : modeLine;
  return [
    "#!/bin/sh",
    "for last; do :; done",
    `[ "$1" = --version ] && { ${versionAnswer}; }`,
    noE ? `[ "$1" = -lde ] && { echo "ls: invalid option -- 'e'" >&2; exit 2; }` : "",
    'if [ "$1" = -lde ]; then',
    `  ${longEntries}`,
    "else",
    `  ${modeLine}`,
    "fi",
    'echo "LS $last" >&2',
    'case "$last" in */identity.dump) kind=dump ;; */ticketarena-dump.*) kind=directory ;; *) kind=DUMP_DIR ;; esac',
    `acl=no; [ "$kind" = ${shellQuoted(aclOn ?? "none")} ] && acl=yes`,
    `[ -n ${shellQuoted(aclAbove)} ] && [ "$last" = ${shellQuoted(aclAbove)} ] && acl=yes`,
    'if [ "$1" = -lde ]; then',
    `  mode=\${out%% *}`,
    `  if [ ${xattr ? "yes" : "no"} = yes ]; then case "$mode" in *@) ;; *) out="$mode@ \${out#* }" ;; esac; fi`,
    "  printf '%s\\n' \"$out\"",
    `  [ $acl = no ] || printf '%s\\n' ${aclEntries.map(shellQuoted).join(" ")}`,
    "  exit 0",
    "fi",
    // macOS's ls -l prints @ for extended attributes and then no + for an ACL.
    `[ ${xattr ? "yes" : "no"} = no ] || { printf '%s@ %s\\n' "\${out%% *}" "\${out#* }"; exit 0; }`,
    `[ $acl = yes ] || { printf '%s\\n' "$out"; exit 0; }`,
    `printf '%s+ %s\\n' "\${out%% *}" "\${out#* }"`,
    "",
  ].join("\n");
}

/**
 * `rm` and `rmdir` as the system's own, or, with `fail`, both failing without removing anything,
 * or, with `failRmdir`, only `rmdir` failing.
 */
function removalStubs(fail: boolean | undefined, failRmdir: boolean | undefined): string[] {
  return [
    fail === true ? "rm() { return 1; }" : 'rm() { /bin/rm "$@"; }',
    fail === true || failRmdir === true ? "rmdir() { return 1; }" : 'rmdir() { /bin/rmdir "$@"; }',
  ];
}

/**
 * The `ls` the real-ACL test runs, chosen by path, never by the host's PATH: on Linux `/usr/bin/ls`
 * or `/bin/ls`, which must be GNU coreutils' (uutils' marks ACLs in a way not verified), so the test
 * fails naming that need rather than skip; macOS's own `/bin/ls`; Git Bash's `/usr/bin/ls` on Windows.
 */
function realAclLs(): string {
  if (process.platform === "darwin") {
    return "/bin/ls";
  }
  const found = spawnSync(
    BASH,
    ["-c", 'for p in /usr/bin/ls /bin/ls; do [ -x "$p" ] && { echo "$p"; exit 0; }; done; exit 1'],
    { encoding: "utf8" },
  );
  const path = found.stdout.trim();
  expect(path, "the real-ACL test needs ls at /usr/bin/ls or /bin/ls").not.toBe("");
  if (process.platform === "linux") {
    const version = spawnSync(BASH, ["-c", `${shellQuoted(path)} --version`], {
      encoding: "utf8",
    }).stdout;
    expect(
      version,
      `the real-ACL test needs GNU coreutils ls at ${path} (on Ubuntu 25.10 and later install coreutils-from-gnu)`,
    ).toContain("GNU coreutils");
  }
  return path;
}

/**
 * Gives `dir` a real ACL that would pass to what is made in it: a default one on Linux (setfacl,
 * which the test requires there rather than skip), an inheritable one on macOS (chmod +a) next to
 * an xattr, whose `@` is what `ls -l` shows instead of the ACL's `+`, and an inheritable NTFS entry
 * for Everyone on Windows.
 */
function grantRealAcl(dir: string): void {
  const granted =
    process.platform === "linux"
      ? spawnSync("setfacl", ["-d", "-m", "u:nobody:r", dir], { encoding: "utf8" })
      : process.platform === "darwin"
        ? spawnSync(
            "/bin/chmod",
            ["+a", "everyone allow list,search,read,file_inherit,directory_inherit", dir],
            { encoding: "utf8" },
          )
        : spawnSync("icacls", [dir, "/grant", "*S-1-1-0:(OI)(CI)R"], { encoding: "utf8" });
  expect(
    granted.error,
    "the ACL tool is missing: on Linux install the acl package (setfacl)",
  ).toBeUndefined();
  expect(granted.status, granted.stderr).toBe(0);
  if (process.platform === "darwin") {
    const tagged = spawnSync("/usr/bin/xattr", ["-w", "com.example.test", "1", dir], {
      encoding: "utf8",
    });
    expect(tagged.status, tagged.stderr).toBe(0);
  }
}

/**
 * The `find` function the stubbed block runs: it reports each path it is asked about to stderr
 * (fd 3) as `FIND <path>` and hands over to the system's own, except that for the path `foreignOwner`
 * every `-user` test fails, as for a directory another uid owns, which a test cannot make without
 * root.
 */
function findStub(foreignOwner = ""): string {
  return [
    `FOREIGN=${shellQuoted(foreignOwner)}`,
    "find() {",
    `  local IFS=$' \\t\\n' arg skip=`,
    "  local -a args=()",
    '  echo "FIND $1" >&3',
    '  for arg in "$@"; do',
    '    if [ -n "$skip" ]; then skip=; continue; fi',
    '    if [ -n "$FOREIGN" ] && [ "$1" = "$FOREIGN" ] && [ "$arg" = -user ]; then args+=(-false); skip=1; continue; fi',
    '    args+=("$arg")',
    "  done",
    `  /usr/bin/find "\${args[@]}"`,
    "}",
  ].join("\n");
}

/** The `ls` on the guard PATH: `realLs` itself where given, else the `lsScript` stub. */
function lsExecutable(options: {
  aclOn?: AclTarget | undefined;
  lsVersion?: LsVersion | undefined;
  xattr?: boolean | undefined;
  noE?: boolean | undefined;
  aclAbove?: string | undefined;
  aclEntries?: readonly string[] | undefined;
  realLs?: string | undefined;
}): string {
  return options.realLs === undefined
    ? lsScript(options.aclOn, options)
    : `#!/bin/sh\nexec ${shellQuoted(options.realLs)} "$@"\n`;
}

/**
 * Where the platform has POSIX modes, the block stopped before psql with `message`; Git Bash maps
 * none onto NTFS, so there every directory reads as drwxr-xr-x and the block dumps.
 */
function expectStoppedWhereModesExist(
  run: { stdout: string; stderr: string; psqlCalls: string[] },
  message: string,
): void {
  if (process.platform === "win32") {
    expect(run.stdout).toContain("AFTER rc=0");
    return;
  }
  expect(run.psqlCalls).toEqual([]);
  expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
  expect(run.stderr).toContain(message);
}

/**
 * `mode` as `ls -l` and `stat -c %A` print it: the type character (`d` for a directory, `-` for
 * anything else here) and the three rwx triplets, with setuid, setgid and sticky shown as `s`/`S`
 * and `t`/`T` in place of the matching execute bit.
 */
function modeString(mode: number): string {
  const triplet = (shift: number, special: number, set: string, unset: string) => {
    const bits = (mode >> shift) & 0o7;
    const execute = (bits & 0o1) !== 0;
    const last = (mode & special) !== 0 ? (execute ? set : unset) : execute ? "x" : "-";
    return `${bits & 0o4 ? "r" : "-"}${bits & 0o2 ? "w" : "-"}${last}`;
  };
  const type = (mode & 0o170000) === 0o040000 ? "d" : "-";
  return `${type}${triplet(6, 0o4000, "s", "S")}${triplet(3, 0o2000, "s", "S")}${triplet(0, 0o1000, "t", "T")}`;
}

/** A parent shell's function `uname` printing `answer`, or none: the block must not consult it. */
const unameFunction = (answer: string | undefined) =>
  answer === undefined ? "" : `uname() { echo ${shellQuoted(answer)}; }`;

/**
 * What `uname -s` prints where `dump` must stop: Git Bash, MSYS2's shells and Cygwin on Windows,
 * another platform, and nothing at all.
 */
const OFF_PLATFORM_UNAMES = [
  "MINGW64_NT-10.0-19045",
  "MSYS_NT-10.0-19045",
  "CYGWIN_NT-10.0-19045",
  "UCRT64_NT-10.0-19045",
  "CLANG64_NT-10.0",
  "CLANGARM64_NT-10.0",
  "FreeBSD",
  "",
];

describe("the record-bound psql block", () => {
  const PASSWORD = "s3cret-record";
  const PASSWORD_ENDING_IN_G = "s3cret-recordG";
  const OLD_PASSWORD = "0ld-s3cret";

  // A real directory outside the checkout: the block resolves the dump's directory physically, so
  // `dump` and `restore` need one that exists. Named as bash names it.
  const dumpRoot = mkdtempSync(join(tmpdir(), "record-psql-dumps-"));
  // The checkout the stubbed block runs from: a directory of its own, so a link the tests point
  // into it never reaches the repository.
  const checkoutRoot = mkdtempSync(join(tmpdir(), "record-psql-checkout-"));
  afterAll(() => {
    rmSync(dumpRoot, { recursive: true, force: true });
    rmSync(checkoutRoot, { recursive: true, force: true });
  });
  const DUMP_DIR = bashPath(dumpRoot);
  // `restore` takes a dump only from a directory `dump` made, named by its mktemp template.
  mkdirSync(join(dumpRoot, "ticketarena-dump.fixture"));
  const DUMP_FILE = `${DUMP_DIR}/ticketarena-dump.fixture/identity.dump`;
  /** `DUMP_DIR` as `pwd -P` names it in bash (Git Bash mounts the temp directory as `/tmp`). */
  const physicalDumpDir = spawnSync(BASH, ["-c", 'cd -P -- "$1" && pwd -P', "bash", DUMP_DIR], {
    encoding: "utf8",
  }).stdout.trim();

  /**
   * Runs the block in the guard bash with `psql`, `pg_dump` and `pg_restore` stubbed: each call goes
   * to stderr (through fd 3, so a block capturing psql's stderr does not swallow it) as
   * `CALL <tool> <args> env:<exported PG* names> pw:<ok, old or wrong>`, `pw:ok` when the exported
   * `PGPASSWORD` is the one typed, `pw:old` when it is `oldPassword` (neither is ever printed). A
   * psql with the old password answers on its endpoint (direct, or `-pooler` host) as `directOld`
   * or `pooledOld` say; any other probe prints `connected`, unless `failNewOn` names its endpoint.
   * The stubbed pg_dump writes a file where `--file=` points, or, as `dumpAs` says, a directory
   * there, or moves the link at `dumpAs.link` there. The `uname` script on the guard PATH prints
   * `uname` for `-s` (default `HOST_UNAME`, so `dump` runs on every platform) and `unameRelease` for
   * `-r`, fails when `uname` is `null`, and is the system's own with `REAL_UNAME`; `unameFunction`
   * defines a shell function `uname` printing it, which the block must not consult. `wslDistro`
   * exports `WSL_DISTRO_NAME` (the guard bash inherits none) and `wslInterop` is the path the block
   * checks for WSL's interop registration (by default one that does not exist). The `ls` script on
   * the guard PATH is the system's own, marking an ACL on the entry `aclOn` names, answering
   * `--version` as `lsVersion` says, marking extended attributes with `xattr` and failing `ls -lde`
   * with `noE` and marking an ACL on the path `aclAbove` too, with the entry lines `aclEntries` (see `lsScript`); `realLs` puts that `ls` itself there instead. `failRemoval` makes
   * `rm` and `rmdir` fail without removing anything, and `failRmdir` only `rmdir`. `find` is
   * `findStub(foreignOwner)`. The stubs set
   * their own IFS, so `ifs`, which
   * the parent shell sets before the block as an operator's shell might, steers only the block;
   * `xtrace` turns on `set -x` in that shell.
   */
  function runStubbed(
    values: Parameters<typeof fillRecordPsql>[1],
    options: {
      connected?: string;
      failProbe?: boolean;
      fail?: string;
      input?: string;
      password?: string;
      oldPassword?: string;
      directOld?: OldAnswer;
      pooledOld?: OldAnswer;
      failNewOn?: "direct" | "pooled";
      readonlyPg?: string;
      ifs?: string;
      xtrace?: boolean;
      dumpAs?: "directory" | { link: string };
      uname?: string | null;
      unameRelease?: string | null;
      unameFunction?: string;
      wslDistro?: string;
      wslInterop?: string;
      aclOn?: AclTarget;
      lsVersion?: LsVersion;
      xattr?: boolean;
      noE?: boolean;
      aclAbove?: string;
      aclEntries?: readonly string[];
      failRemoval?: boolean;
      failRmdir?: boolean;
      foreignOwner?: string;
      realLs?: string;
    } = {},
  ) {
    const password = options.password ?? PASSWORD;
    const {
      oldPassword = "",
      failNewOn = "",
      directOld = "refused",
      pooledOld = "refused",
    } = options;
    const dumpWrite = dumpWriteCommand(options.dumpAs);
    const stub = [
      "exec 3>&2",
      `CONNECTED='${options.connected ?? RECORD_DB}'`,
      `PROBE_RC=${options.failProbe === true ? 2 : 0}`,
      `FAIL='${options.fail ?? ""}'`,
      `TYPED='${password}'`,
      `OLD='${oldPassword}'`,
      `NEW_FAIL='${failNewOn}'`,
      oldAnswerStub("old_direct", directOld),
      oldAnswerStub("old_pooled", pooledOld),
      `report() { local pg="" n pw=wrong; for n in $(compgen -e); do case "$n" in PG*) pg="$pg $n" ;; esac; done; [ "\${PGPASSWORD-}" = "$TYPED" ] && pw=ok; [ -n "$OLD" ] && [ "\${PGPASSWORD-}" = "$OLD" ] && pw=old; echo "CALL $* env:$pg pw:$pw" >&3; }`,
      [
        "psql() {",
        `  local IFS=$' \\t\\n' arg endpoint=direct`,
        '  report psql "$@"',
        '  for arg in "$@"; do case "$arg" in postgresql://*-pooler.*) endpoint=pooled ;; esac; done',
        `  if [ -n "$OLD" ] && [ "\${PGPASSWORD-}" = "$OLD" ]; then "old_$endpoint"; return; fi`,
        '  case "$*" in *current_database*) [ "$endpoint" = "$NEW_FAIL" ] && return 2; [ "$PROBE_RC" -eq 0 ] && echo "$CONNECTED"; return "$PROBE_RC" ;; esac',
        '  case "$*" in *"$FAIL"*) [ -n "$FAIL" ] && return 3 ;; esac',
        "  return 0",
        "}",
      ].join("\n"),
      ...["pg_dump", "pg_restore"].map(
        (tool) =>
          `${tool}() { local IFS=$' \\t\\n' arg; report ${tool} "$@"; echo "UMASK $(umask)" >&3; for arg in "$@"; do case "$arg" in --file=*) ${dumpWrite} ;; esac; done; [ "$FAIL" = ${tool} ] && return 3; return 0; }`,
      ),
      // mktemp, find, rm and rmdir are the externals the block runs itself; the guard PATH holds only
      // the CLI stubs.
      'mktemp() { /usr/bin/mktemp "$@"; }',
      findStub(options.foreignOwner),
      ...removalStubs(options.failRemoval, options.failRmdir),
      unameFunction(options.unameFunction),
      wslDistroExport(options.wslDistro),
      libpqExports(MISLEADING_LIBPQ),
      options.readonlyPg === undefined ? "" : `readonly ${options.readonlyPg}`,
      options.ifs === undefined ? "" : `IFS='${options.ifs}'`,
      options.xtrace === true ? "set -x" : "",
    ].join("\n");
    const script = `${stub}\n${fillRecordPsql(recordPsqlBlock(), {
      host: RECORD_HOST,
      database: RECORD_DB,
      role: "app",
      dumpDir: DUMP_DIR,
      dumpFile: DUMP_FILE,
      wslInterop: options.wslInterop,
      ...values,
    })}\necho "AFTER rc=$?"\n`;
    const uname = unameScript(options.uname, options.unameRelease);
    const run = runGuardedBash(script, options.input ?? `${password}\n`, checkoutRoot, {
      uname,
      ls: lsExecutable(options),
    });
    expect(run.marker, "the block reached a real CLI past its stub").toBe("");
    const psqlCalls = run.stderr.split("\n").filter((line) => line.startsWith("CALL "));
    return { ...run, psqlCalls };
  }

  const recordUrl = `postgresql://app@${RECORD_HOST}/${RECORD_DB}?${RECORD_PSQL_TLS}`;
  const pooledHost = RECORD_HOST.replace(/^([^.]*)\./, "$1-pooler.");
  const pooledUrl = `postgresql://app@${pooledHost}/${RECORD_DB}?${RECORD_PSQL_TLS}`;
  const probeOn = (url: string) =>
    `CALL psql ${url} -X -A -t -v ON_ERROR_STOP=1 -c SELECT current_database() env: PGPASSWORD pw:ok`;
  const probeCall = probeOn(recordUrl);
  const oldTry = (url: string) =>
    `CALL psql ${url} -X -v ON_ERROR_STOP=1 -c select 1 env: PGPASSWORD pw:old`;
  const runbookCall = (file: string) =>
    `CALL psql ${recordUrl} -X -v ON_ERROR_STOP=1 -f ${file} env: PGPASSWORD pw:ok`;
  const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  /** pg_dump writes into a fresh `ticketarena-dump.XXXXXXXX` directory the block made in DUMP_DIR. */
  const dumpCallPattern = new RegExp(
    `^CALL pg_dump --format=custom --no-owner --no-privileges --file=(${escaped(physicalDumpDir)}/ticketarena-dump\\.[^/ ]+/identity\\.dump) --dbname=${escaped(recordUrl)} env: PGPASSWORD pw:ok$`,
  );
  const restoreCall = `CALL pg_restore --no-owner --no-privileges --exit-on-error --single-transaction --dbname=${recordUrl} -- ${DUMP_FILE} env: PGPASSWORD pw:ok`;
  /** The path the dump was written to, as the block prints it for the restore's DUMP_FILE. */
  const printedDump = (stdout: string) =>
    /^the dump is (.+): set it as DUMP_FILE for STEP='restore'$/m.exec(stdout)?.[1];

  for (const [step, files] of [
    ["3", [RUNBOOK]],
    ["4", [TOKEN_RUNBOOK, SESSION_RUNBOOK]],
  ] as const) {
    it(`runs step ${step}'s runbooks on the record's URL, after the database probe, with only PGPASSWORD of libpq's variables`, () => {
      const run = runStubbed({ step });

      expect(run.error).toBeUndefined();
      expect(run.psqlCalls).toEqual([probeCall, ...files.map(runbookCall)]);
      expect(run.stdout).toContain("AFTER rc=0");
      expect(run.stdout + run.stderr).not.toContain(PASSWORD);
      expect(run.stdout + run.stderr).not.toContain(MISLEADING_LIBPQ.PGPASSWORD);
    });
  }

  it("opens an interactive session on the record's URL after the probe for the operator's checks", () => {
    const run = runStubbed({ step: "session" });

    expect(run.psqlCalls).toEqual([probeCall, `CALL psql ${recordUrl} -X env: PGPASSWORD pw:ok`]);
    expect(run.stdout).toContain("AFTER rc=0");
  });

  it("runs no runbook when psql reaches another database than the record", () => {
    const run = runStubbed({ step: "3" }, { connected: "neondb" });

    expect(run.psqlCalls).toEqual([probeCall]);
    expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    expect(run.stderr).toContain(
      "psql reached another database than RECORD_DB: stop, nothing was changed",
    );
  });

  it("runs no runbook when the probe fails", () => {
    const run = runStubbed({ step: "4" }, { failProbe: true });

    expect(run.psqlCalls).toEqual([probeCall]);
    expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    expect(run.stderr).toContain("psql could not reach the record: stop, nothing was changed");
  });

  it("stops step 4 before the session runbook when the reset-token runbook fails", () => {
    const run = runStubbed({ step: "4" }, { fail: TOKEN_RUNBOOK });

    expect(run.psqlCalls).toEqual([probeCall, runbookCall(TOKEN_RUNBOOK)]);
    expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    expect(run.stderr).toContain("the reset-token runbook failed: stop");
  });

  describe("STEP='old-password', step 4's check that the old password is refused", () => {
    const PASSED = "the old password is refused on the direct and the pooled endpoint";
    const both = `${OLD_PASSWORD}\n${PASSWORD}\n`;
    const old = (options: Parameters<typeof runStubbed>[1] = {}) =>
      runStubbed({ step: "old-password" }, { oldPassword: OLD_PASSWORD, input: both, ...options });

    it("passes only after the new password reaches the record on the direct and the pooled endpoint, and the old one is refused for the role on both", () => {
      const run = old();

      expect(run.error).toBeUndefined();
      expect(run.psqlCalls).toEqual([
        probeCall,
        probeOn(pooledUrl),
        oldTry(recordUrl),
        oldTry(pooledUrl),
      ]);
      expect(run.stdout).toContain(PASSED);
      expect(run.stdout).toContain("AFTER rc=0");
      for (const secret of [PASSWORD, OLD_PASSWORD, MISLEADING_LIBPQ.PGPASSWORD]) {
        expect(run.stdout + run.stderr).not.toContain(secret);
      }
    });

    it("uses the record's direct host and its -pooler form, <first label>-pooler.<rest>, and no other", () => {
      const run = old();
      const hosts = run.psqlCalls.map((call) => /postgresql:\/\/app@([^/]+)\//.exec(call)?.[1]);

      expect(pooledHost).toBe("new-cluster-pooler.example.test");
      expect(new Set(hosts)).toEqual(new Set([RECORD_HOST, pooledHost]));
    });

    it("lets psql see PGPASSWORD alone of libpq's variables, although the parent exported others", () => {
      const run = old();

      expect(run.psqlCalls).toHaveLength(4);
      for (const call of run.psqlCalls) {
        expect(call).toMatch(/ env: PGPASSWORD pw:(ok|old)$/);
      }
    });

    for (const { endpoint, answer, probesBeforeStop, newFails } of OLD_PASSWORD_ENDPOINTS) {
      it(`stops without trying the old password when the new one does not connect on the ${endpoint} endpoint`, () => {
        const run = old({ failNewOn: endpoint });

        expect(run.psqlCalls).toEqual([probeCall, probeOn(pooledUrl)].slice(0, probesBeforeStop));
        expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
        expect(run.stdout).not.toContain(PASSED);
        expect(run.stderr).toContain(newFails);
      });

      for (const reason of OTHER_FAILURES) {
        it(`stops, not passes, when the old password fails on the ${endpoint} endpoint for another reason (${reason})`, () => {
          const run = old({ [answer]: reason });

          expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
          expect(run.stdout).not.toContain(PASSED);
          expect(run.stderr).toContain(
            `the old password failed on the ${endpoint} endpoint for another reason than a refused password: stop`,
          );
        });
      }

      it(`passes when Neon's proxy refuses the old password for the role on the ${endpoint} endpoint, in single quotes`, () => {
        const run = old({ [answer]: "refused by Neon's proxy" });

        expect(run.psqlCalls).toEqual([
          probeCall,
          probeOn(pooledUrl),
          oldTry(recordUrl),
          oldTry(pooledUrl),
        ]);
        expect(run.stdout).toContain(PASSED);
        expect(run.stdout).toContain("AFTER rc=0");
      });

      it(`stops with a clear message when the old password still connects on the ${endpoint} endpoint`, () => {
        const run = old({ [answer]: "accept" });

        expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
        expect(run.stdout).not.toContain(PASSED);
        expect(run.stderr).toContain(
          `the old password still connects on the ${endpoint} endpoint: stop, an app writer may still be connected`,
        );
      });
    }

    it("passes when Neon's proxy refuses the old password for the role on both endpoints", () => {
      const run = old({
        directOld: "refused by Neon's proxy",
        pooledOld: "refused by Neon's proxy",
      });

      expect(run.stdout).toContain(PASSED);
      expect(run.stdout).toContain("AFTER rc=0");
    });

    it('keeps both passwords intact when the parent shell set IFS to "G" and they hold a G', () => {
      const run = old({
        ifs: "G",
        password: PASSWORD_ENDING_IN_G,
        oldPassword: "0ld-Gs3cretG",
        input: `0ld-Gs3cretG\n${PASSWORD_ENDING_IN_G}\n`,
      });

      expect(run.psqlCalls).toEqual([
        probeCall,
        probeOn(pooledUrl),
        oldTry(recordUrl),
        oldTry(pooledUrl),
      ]);
      expect(run.stdout).toContain(PASSED);
    });

    // An inherited `set -x` would trace `PGPASSWORD="$OLD_PASSWORD" psql …` with the password
    // expanded; the block turns it off first.
    it("prints neither password to stderr when the parent shell set -x", () => {
      const run = old({ xtrace: true });

      expect(run.stdout).toContain(PASSED);
      expect(run.stderr).toContain("+ set +x");
      expect(run.stderr).not.toContain(OLD_PASSWORD);
      expect(run.stderr).not.toContain(PASSWORD);
    });

    for (const input of ["", "\n"]) {
      it(`runs no psql when it reads no old password (${JSON.stringify(input)} on stdin)`, () => {
        const run = old({ input });

        expect(run.psqlCalls).toEqual([]);
        expect(run.stderr).toContain("no old password read: stop");
      });
    }

    it("runs no psql when it reads the old password but no new one", () => {
      const run = old({ input: `${OLD_PASSWORD}\n` });

      expect(run.psqlCalls).toEqual([]);
      expect(run.stderr).toContain("no password read: stop");
    });

    it("runs no psql and reads no password with a RECORD_HOST that has no domain to derive the -pooler host from", () => {
      const run = runStubbed(
        { step: "old-password", host: "localhost" },
        { oldPassword: OLD_PASSWORD, input: both },
      );

      expect(run.psqlCalls).toEqual([]);
      expect(run.stderr).toContain(
        "RECORD_HOST has no domain to derive its -pooler host from: stop",
      );
      expect(run.stderr).not.toContain("password read");
    });
  });

  it("runs pg_dump on the record's URL, after the database probe, into a new private directory under DUMP_DIR, and prints the dump's path", () => {
    const run = runStubbed({ step: "dump" });

    expect(run.error).toBeUndefined();
    expect(run.psqlCalls).toHaveLength(2);
    expect(run.psqlCalls[0]).toBe(probeCall);
    const written = dumpCallPattern.exec(run.psqlCalls[1] ?? "")?.[1];
    expect(written, run.psqlCalls[1]).toBeDefined();
    expect(printedDump(run.stdout)).toBe(written);
    expect(run.stdout).toContain("AFTER rc=0");
    expect(run.stdout + run.stderr).not.toContain(PASSWORD);
    expect(run.stdout + run.stderr).not.toContain(MISLEADING_LIBPQ.PGPASSWORD);
  });

  it("runs pg_restore on the record's URL, after the database probe, with only PGPASSWORD of libpq's variables", () => {
    const run = runStubbed({ step: "restore" });

    expect(run.error).toBeUndefined();
    expect(run.psqlCalls).toEqual([probeCall, restoreCall]);
    expect(run.stdout).toContain("AFTER rc=0");
    expect(run.stdout + run.stderr).not.toContain(PASSWORD);
  });

  for (const [mode, tool, message] of [
    ["dump", "pg_dump", "pg_dump failed: stop, this dump is not valid"],
    ["restore", "pg_restore", "pg_restore failed: stop"],
  ] as const) {
    it(`runs no ${tool} when the probe reaches another database than the record (STEP='${mode}')`, () => {
      const run = runStubbed({ step: mode }, { connected: "neondb" });

      expect(run.psqlCalls).toEqual([probeCall]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(
        "psql reached another database than RECORD_DB: stop, nothing was changed",
      );
    });

    it(`runs no ${tool} when the probe fails (STEP='${mode}')`, () => {
      const run = runStubbed({ step: mode }, { failProbe: true });

      expect(run.psqlCalls).toEqual([probeCall]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain("psql could not reach the record: stop, nothing was changed");
    });

    it(`stops with a non-zero exit when ${tool} fails (STEP='${mode}')`, () => {
      const run = runStubbed({ step: mode }, { fail: tool });

      expect(run.psqlCalls).toHaveLength(2);
      expect(run.psqlCalls[1]).toContain(`CALL ${tool} `);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(message);
    });
  }

  for (const { mode, name, field } of DUMP_PATH_MODES) {
    for (const [why, value] of [
      ["left as its placeholder", null],
      ["empty", ""],
    ] as const) {
      it(`runs nothing and reads no password with ${name} ${why} (STEP='${mode}')`, () => {
        const run = runStubbed({ step: mode, [field]: value });

        expect(run.psqlCalls).toEqual([]);
        expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
        expect(run.stderr).toContain(`${name} is empty or a placeholder: stop`);
        expect(run.stderr).not.toContain("no password read");
      });
    }
  }

  // pg_restore reads an argument starting with `-` as an option: a later `--dbname=` would take
  // the load away from the record. Only an absolute path, free of control characters and `..`,
  // whose directory exists and lies outside the checkout the block runs from once links are
  // resolved, reaches pg_dump or pg_restore.
  const checkout = bashPath(checkoutRoot);
  const throughParent = `${DUMP_DIR}/../${basename(checkoutRoot)}`;
  for (const { mode, name, field, file, missing } of DUMP_PATH_MODES) {
    for (const [why, value, message] of [
      ["an option to pg_restore", "--dbname=postgresql://other/x", "is not an absolute path"],
      ["a short option", "-x", "is not an absolute path"],
      ["a relative path", "backups/identity.dump", "is not an absolute path"],
      [
        "a path holding a newline",
        `${DUMP_DIR}/identity\n--dbname=postgresql://other/x`,
        "holds a control character",
      ],
      ["a path holding a tab", `${DUMP_DIR}/identity\t.dump`, "holds a control character"],
      [
        "a path in the checkout",
        `${checkout}${file}`,
        "lies in the checkout once links are resolved",
      ],
      ["a path through .. into the checkout", `${throughParent}${file}`, "holds a .. component"],
      ["a path whose directory does not exist", `${DUMP_DIR}/missing${file}`, missing],
    ] as const) {
      it(`runs nothing and reads no password with ${name} ${why} (STEP='${mode}')`, () => {
        const run = runStubbed({ step: mode, [field]: value });

        expect(run.psqlCalls).toEqual([]);
        expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
        expect(run.stderr).toContain(`${name} ${message}: stop`);
        expect(run.stderr).not.toContain("no password read");
      });
    }

    // The assertion on the link proves that it exists on every platform, so no case is skipped.
    it(`runs nothing and reads no password with ${name} under a linked directory pointing into the checkout (STEP='${mode}')`, () => {
      const link = join(dumpRoot, `into-checkout-${mode}`);
      linkDirectory(checkoutRoot, link);
      try {
        expect(lstatSync(link).isSymbolicLink()).toBe(true);
        const linked = bashPath(link);
        const run = runStubbed({
          step: mode,
          [field]: `${linked}${file}`,
        });

        expect(run.psqlCalls).toEqual([]);
        expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
        expect(run.stderr).toContain(`${name} lies in the checkout once links are resolved: stop`);
        expect(run.stderr).not.toContain("no password read");
      } finally {
        unlinkDirectory(link);
      }
    });
  }

  it("refuses a DUMP_DIR that is a file, not a directory", () => {
    const file = join(dumpRoot, "a-file");
    writeFileSync(file, "not a directory");
    const run = runStubbed({ step: "dump", dumpDir: bashPath(file) });

    expect(run.psqlCalls).toEqual([]);
    expect(run.stderr).toContain("DUMP_DIR is not an existing directory: stop");
    expect(readFileSync(file, "utf8")).toBe("not a directory");
  });

  it("prints a cleanup command that deletes the dump and its directory alone, quoted for bash", () => {
    // A quote and a space in DUMP_DIR: a command pasted as printed must still name these paths.
    const quoted = join(dumpRoot, "it's dumps");
    mkdirSync(quoted);
    const run = runStubbed({ step: "dump", dumpDir: bashPath(quoted).replaceAll("'", "'\\''") });

    expect(run.stdout).toContain("AFTER rc=0");
    const file = /^the dump is (.+): set it as DUMP_FILE for STEP='restore'$/m.exec(
      run.stdout,
    )?.[1];
    expect(file, run.stdout).toBeDefined();
    const dumpFile = file ?? "";
    const dir = dumpFile.replace(/\/identity\.dump$/, "");
    expect(dir).toMatch(/\/it's dumps\/ticketarena-dump\.[^/]+$/);
    const cleanup = `rm -- ${shellQuoted(dumpFile)} && rmdir -- ${shellQuoted(dir)}`;
    expect(run.stdout).toContain(`the dump's cleanup, once the restore is verified: ${cleanup}\n`);

    const removed = spawnSync(BASH, ["-c", `PATH=/usr/bin:$PATH; ${cleanup}`], {
      encoding: "utf8",
    });
    expect(removed.stderr).toBe("");
    expect(removed.status).toBe(0);
    expect(spawnSync(BASH, ["-c", 'test -e "$1"', "bash", dir]).status).not.toBe(0);
    expect(existsSync(quoted)).toBe(true);
    expect(existsSync(join(dumpRoot, "ticketarena-dump.fixture"))).toBe(true);
  });

  for (const [why, value, message] of [
    [
      "a file outside a directory dump made",
      `${DUMP_DIR}/identity.dump`,
      "is not in a ticketarena-dump.* directory dump made",
    ],
    ["a path ending in /", `${DUMP_DIR}/ticketarena-dump.fixture/`, "ends in /"],
  ] as const) {
    it(`runs nothing and reads no password with DUMP_FILE ${why} (STEP='restore')`, () => {
      const run = runStubbed({ step: "restore", dumpFile: value });

      expect(run.psqlCalls).toEqual([]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(`DUMP_FILE ${message}: stop`);
      expect(run.stderr).not.toContain("no password read");
    });
  }

  // The assertion on the link proves that it exists on every platform, so no case is skipped.
  it("runs nothing and reads no password with DUMP_FILE a link (STEP='restore')", () => {
    const real = join(mkdtempSync(join(dumpRoot, "link-target-")), "real.dump");
    writeFileSync(real, "dumped");
    const link = join(dumpRoot, "ticketarena-dump.fixture", "linked.dump");
    linkFile(real, link);
    try {
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      const run = runStubbed({ step: "restore", dumpFile: bashPath(link) });

      expect(run.psqlCalls).toEqual([]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain("DUMP_FILE is a symbolic link: stop");
      expect(run.stderr).not.toContain("no password read");
    } finally {
      unlinkDirectory(link);
    }
  });

  // A link can lead a typed path free of control characters to a name holding a newline. Windows
  // allows no newline in a file name, so there the test asserts that refusal instead of skipping.
  it("runs nothing and reads no password with DUMP_DIR a link to a directory whose name holds a newline (STEP='dump')", () => {
    const target = join(dumpRoot, "new\nline");
    if (process.platform === "win32") {
      expect(() => mkdirSync(target)).toThrow();
      return;
    }
    mkdirSync(target, { mode: 0o700 });
    const link = join(dumpRoot, "to-newline");
    symlinkSync(target, link);
    try {
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      const run = runStubbed({ step: "dump", dumpDir: bashPath(link) }, { input: "" });

      expect(run.psqlCalls).toEqual([]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(resolvesToControl("DUMP_DIR"));
      expect(run.stderr).not.toContain("no password read");
    } finally {
      rmSync(link, { force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  // Command substitution strips every trailing newline, so `$(pwd -P)` would turn a name ending in
  // a newline into its sibling without one: the control-character check would pass, and `dump`
  // would write into the sibling or `restore` would check it while loading from the original. The
  // sibling exists here, and the password is typed, so a block that kept going would reach it.
  // Windows allows no newline in a file name, so there the test asserts that refusal instead.
  it("refuses DUMP_DIR a link to a directory whose name ends in a newline and leaves the sibling without it empty (STEP='dump')", () => {
    const target = join(dumpRoot, "trailing\n");
    if (process.platform === "win32") {
      expect(() => mkdirSync(target)).toThrow();
      return;
    }
    const sibling = join(dumpRoot, "trailing");
    mkdirSync(target, { mode: 0o700 });
    mkdirSync(sibling, { mode: 0o700 });
    const link = join(dumpRoot, "to-trailing");
    symlinkSync(target, link);
    try {
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      const run = runStubbed({ step: "dump", dumpDir: bashPath(link) });

      expect(run.psqlCalls).toEqual([]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(resolvesToControl("DUMP_DIR"));
      expect(run.stderr).not.toContain("no password read");
      expect(readdirSync(sibling)).toEqual([]);
      expect(readdirSync(target)).toEqual([]);
    } finally {
      rmSync(link, { force: true });
      rmSync(target, { recursive: true, force: true });
      rmSync(sibling, { recursive: true, force: true });
    }
  });

  it("refuses DUMP_FILE under a link to a dump directory whose name ends in a newline, with the sibling without it present (STEP='restore')", () => {
    const target = join(dumpRoot, "ticketarena-dump.trailing\n");
    if (process.platform === "win32") {
      expect(() => mkdirSync(target)).toThrow();
      return;
    }
    const sibling = join(dumpRoot, "ticketarena-dump.trailing");
    mkdirSync(target, { mode: 0o700 });
    mkdirSync(sibling, { mode: 0o700 });
    writeFileSync(join(target, "identity.dump"), "dumped");
    const link = join(dumpRoot, "to-trailing-dump");
    symlinkSync(target, link);
    try {
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      const run = runStubbed({ step: "restore", dumpFile: `${bashPath(link)}/identity.dump` });

      expect(run.psqlCalls).toEqual([]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(resolvesToControl("DUMP_FILE"));
      expect(run.stderr).not.toContain("no password read");
      expect(readdirSync(sibling)).toEqual([]);
    } finally {
      rmSync(link, { force: true });
      rmSync(target, { recursive: true, force: true });
      rmSync(sibling, { recursive: true, force: true });
    }
  });

  // Git Bash maps no POSIX mode onto NTFS: every directory reads as drwxr-xr-x there, so the check
  // can refuse nothing on Windows, which is why `dump` refuses Windows itself. With uname answering
  // Linux, the test asserts that on Windows rather than skipping it.
  for (const mode of [0o770, 0o707]) {
    it(`refuses a DUMP_DIR with mode ${mode.toString(8)}, writable by group or others, where the platform has modes (STEP='dump')`, () => {
      const open = join(dumpRoot, `open-${mode.toString(8)}`);
      mkdirSync(open);
      chmodSync(open, mode);
      try {
        const run = runStubbed({ step: "dump", dumpDir: bashPath(open) });

        if (process.platform === "win32") {
          expect(run.stdout).toContain("AFTER rc=0");
        } else {
          expect(run.psqlCalls).toEqual([]);
          expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
          expect(run.stderr).toContain("DUMP_DIR is writable by group or others: stop");
          expect(run.stderr).not.toContain("no password read");
        }
      } finally {
        rmSync(open, { recursive: true, force: true });
      }
    });
  }

  /** `path` as `pwd -P` names it in bash once every link in it is resolved. */
  const physical = (path: string) =>
    spawnSync(BASH, ["-c", 'cd -P -- "$1" && pwd -P', "bash", bashPath(path)], {
      encoding: "utf8",
    }).stdout.trim();
  /** Every directory from `/` down to the resolved `dir`, as the block walks them. */
  const pathFromRoot = (dir: string) => [
    "/",
    ...dir
      .split("/")
      .filter((part) => part !== "")
      .map((_, index, parts) => `/${parts.slice(0, index + 1).join("/")}`),
  ];

  // Another account that may rename entries in a directory above DUMP_DIR can swap the checked
  // DUMP_DIR for its own before pg_dump resolves the path again. Git Bash maps no POSIX mode onto
  // NTFS, so there the open parent reads as drwxr-xr-x and the block passes: asserted, not skipped.
  it.each([
    ["777", 0o777],
    ["770", 0o770],
    ["707", 0o707],
  ])(
    "reads no password when a directory above DUMP_DIR has mode %s, writable by group or others without the sticky bit",
    (_, mode) => {
      const parent = mkdtempSync(join(dumpRoot, "open-parent-"));
      const inner = join(parent, "inner");
      mkdirSync(inner, { mode: 0o700 });
      chmodSync(parent, mode);
      try {
        // A password on stdin, so a Windows run dumps; elsewhere no psql call shows the block
        // stopped before it read it.
        const run = runStubbed({ step: "dump", dumpDir: bashPath(inner) });

        expectStoppedWhereModesExist(run, changeableBy(physical(parent)));
      } finally {
        chmodSync(parent, 0o700);
        rmSync(parent, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["1777", 0o1777],
    ["1770", 0o1770],
  ])(
    "dumps under a sticky directory with mode %s, as /tmp is, where others cannot rename what they do not own",
    (_, mode) => {
      const parent = mkdtempSync(join(dumpRoot, "sticky-parent-"));
      const inner = join(parent, "inner");
      mkdirSync(inner, { mode: 0o700 });
      chmodSync(parent, mode);
      try {
        const run = runStubbed({ step: "dump", dumpDir: bashPath(inner) });

        expect(run.stderr).not.toContain("can be changed by another account");
        expect(run.stdout).toContain("AFTER rc=0");
        expect(printedDump(run.stdout)).toBeDefined();
      } finally {
        chmodSync(parent, 0o700);
        rmSync(parent, { recursive: true, force: true });
      }
    },
  );

  it("reads no password when a directory above DUMP_DIR is owned by another uid", () => {
    const above = physicalDumpDir.slice(0, physicalDumpDir.lastIndexOf("/"));
    const run = runStubbed({ step: "dump" }, { foreignOwner: above, input: "" });

    expect(run.psqlCalls).toEqual([]);
    expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    expect(run.stderr).toContain(changeableBy(above));
    expect(run.stderr).not.toContain("no password read");
  });

  it("reads no password when / itself is owned by another uid", () => {
    const run = runStubbed({ step: "dump" }, { foreignOwner: "/", input: "" });

    expect(run.psqlCalls).toEqual([]);
    expect(run.stderr).toContain(changeableBy("/"));
    expect(run.stderr).not.toContain("no password read");
  });

  it("checks the owner and mode of every directory from / down to DUMP_DIR, in that order, before the password", () => {
    const run = runStubbed({ step: "dump" });
    const asked = run.stderr.split("\n").filter((line) => line.startsWith("FIND "));

    expect(run.stdout).toContain("AFTER rc=0");
    // The first is DUMP_DIR's own mode check, which allows no sticky bit.
    expect(asked).toEqual([
      `FIND ${physicalDumpDir}`,
      ...pathFromRoot(physicalDumpDir).map((dir) => `FIND ${dir}`),
    ]);
  });

  it("stops when pg_dump left a directory, not a regular file, at the dump's path", () => {
    const run = runStubbed({ step: "dump" }, { dumpAs: "directory" });

    expect(run.psqlCalls).toHaveLength(2);
    expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    expect(run.stdout).not.toContain("the dump is ");
    expect(run.stderr).toContain("the dump is not a regular file: stop, this dump is not valid");
  });

  // On Linux the link points at a regular file, so only the link test refuses it; on Windows it is
  // a junction to a directory, refused by both. The assertion on the link proves it exists.
  it("stops when pg_dump left a link at the dump's path", () => {
    const real = join(mkdtempSync(join(dumpRoot, "link-target-")), "elsewhere.dump");
    writeFileSync(real, "dumped");
    const link = join(dumpRoot, "planted-link");
    linkFile(real, link);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    const run = runStubbed({ step: "dump" }, { dumpAs: { link } });

    expect(existsSync(link)).toBe(false);
    expect(run.psqlCalls).toHaveLength(2);
    expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    expect(run.stdout).not.toContain("the dump is ");
    expect(run.stderr).toContain("the dump is not a regular file: stop, this dump is not valid");
  });

  it("runs pg_dump with umask 077, so the dump and its directory are readable by the operator's user alone", () => {
    const run = runStubbed({ step: "dump" });

    expect(run.stderr).toContain("UMASK 0077");
    const written = printedDump(run.stdout);
    expect(written).toBeDefined();
    expectPrivateDump(join(dumpRoot, ...(written ?? "").slice(physicalDumpDir.length).split("/")));
  });

  it("overwrites nothing: each dump goes into a directory of its own that did not exist, and restore reads it", () => {
    const first = runStubbed({ step: "dump" });
    const second = runStubbed({ step: "dump" });
    const firstPath = printedDump(first.stdout);
    const secondPath = printedDump(second.stdout);

    expect(firstPath).toBeDefined();
    expect(secondPath).toBeDefined();
    expect(secondPath).not.toBe(firstPath);
    expect(firstPath?.replace(/\/identity\.dump$/, "")).not.toBe(
      secondPath?.replace(/\/identity\.dump$/, ""),
    );

    const load = runStubbed({ step: "restore", dumpFile: firstPath ?? "" });

    expect(load.psqlCalls).toEqual([
      probeCall,
      restoreCall.replace(` -- ${DUMP_FILE} `, ` -- ${firstPath} `),
    ]);
    expect(load.stdout).toContain("AFTER rc=0");
  });

  for (const os of OFF_PLATFORM_UNAMES) {
    it(`runs no pg_dump and reads no password where uname -s is neither Linux nor Darwin (${JSON.stringify(os)}, STEP='dump')`, () => {
      const run = runStubbed({ step: "dump" }, { uname: os });

      expect(run.psqlCalls).toEqual([]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(`${DUMP_OFF_PLATFORM} "${os}"`);
      expect(run.stderr).not.toContain("no password read");
    });
  }

  it("dumps where uname -s says Darwin", () => {
    const run = runStubbed({ step: "dump" }, { uname: "Darwin" });

    expect(run.psqlCalls).toHaveLength(2);
    expect(run.stdout).toContain("AFTER rc=0");
    expect(printedDump(run.stdout)).toBeDefined();
  });

  // The block stops under WSL before it looks at DUMP_DIR, so fixed paths under /mnt/ and outside it
  // need not exist, and the test does not depend on where TMPDIR lives. Stdin is empty: a block that
  // read the password before the WSL check would stop with the missing-password error instead.
  describe.each(WSL_RELEASES)("under WSL by its kernel release (%s)", (release) => {
    it.each(["/mnt/c/ticketarena-wsl/dumps", "/nonexistent/ticketarena-wsl/dumps"])(
      "runs no pg_dump and reads no password with DUMP_DIR %s (STEP='dump')",
      (dumpDir) => {
        const run = runStubbed({ step: "dump", dumpDir }, { unameRelease: release, input: "" });

        expect(run.psqlCalls).toEqual([]);
        expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
        expect(run.stderr).toContain(DUMP_UNDER_WSL);
        expect(run.stderr).not.toContain("no password read");
        expect(run.stderr).not.toContain("DUMP_DIR is not an existing directory");
      },
    );
  });

  it.each(WSL_RELEASES)("still restores under WSL (%s)", (release) => {
    const run = runStubbed({ step: "restore" }, { unameRelease: release });

    expect(run.stderr).not.toContain(DUMP_UNDER_WSL);
    expect(run.psqlCalls).toEqual([probeCall, restoreCall]);
    expect(run.stdout).toContain("AFTER rc=0");
  });

  // uname says plain Linux: each other WSL signal alone stops dump, and restore still runs.
  describe.each([
    ["WSL_DISTRO_NAME is set", { wslDistro: "Ubuntu" }],
    ["the WSLInterop path exists", { wslInterop: DUMP_DIR }],
  ] as const)("under WSL where %s", (_signal, signal) => {
    // Empty stdin: a password read before the WSL check would print the missing-password error.
    it("runs no pg_dump and reads no password (STEP='dump')", () => {
      const run = runStubbed({ step: "dump" }, { ...signal, input: "" });

      expect(run.psqlCalls).toEqual([]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(DUMP_UNDER_WSL);
      expect(run.stderr).not.toContain("no password read");
    });

    it("still restores", () => {
      const run = runStubbed({ step: "restore" }, signal);

      expect(run.stderr).not.toContain(DUMP_UNDER_WSL);
      expect(run.psqlCalls).toEqual([probeCall, restoreCall]);
      expect(run.stdout).toContain("AFTER rc=0");
    });
  });

  /** A fresh DUMP_DIR of its own, so the test can see what the block left in it. */
  const freshDumpDir = () => mkdtempSync(join(dumpRoot, "acl-"));

  it("runs no pg_dump and reads no password when ls marks an ACL on DUMP_DIR (STEP='dump')", () => {
    const dir = freshDumpDir();
    const run = runStubbed(
      { step: "dump", dumpDir: bashPath(dir) },
      { aclOn: "DUMP_DIR", input: "" },
    );

    expect(run.psqlCalls).toEqual([]);
    expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    expect(run.stderr).toContain(DUMP_DIR_ACL);
    expect(run.stderr).not.toContain("no password read");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("stops before pg_dump and removes the new directory when ls marks an ACL on it", () => {
    const dir = freshDumpDir();
    const run = runStubbed({ step: "dump", dumpDir: bashPath(dir) }, { aclOn: "directory" });

    expect(run.psqlCalls).toEqual([probeCall]);
    expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    expect(run.stderr).toContain(DUMP_NEW_DIR_ACL);
    expect(run.stderr).toMatch(/^LS .*\/ticketarena-dump\.[^/]+$/m);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("stops, prints no dump path and deletes the dump and its directory when ls marks an ACL on the dump", () => {
    const dir = freshDumpDir();
    const run = runStubbed({ step: "dump", dumpDir: bashPath(dir) }, { aclOn: "dump" });

    expect(run.psqlCalls).toHaveLength(2);
    expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    expect(run.stdout).not.toContain("the dump is ");
    expect(run.stderr).toContain(`${DUMP_FILE_ACL}, ${DUMP_FILE_DELETED}`);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("prints the quoted cleanup command when it cannot delete a dump ls marks an ACL on", () => {
    const run = runStubbed({ step: "dump" }, { aclOn: "dump", failRemoval: true });

    expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    expect(run.stdout).not.toContain("the dump is ");
    expect(run.stderr).toContain(DUMP_FILE_ACL);
    expect(run.stderr).not.toContain(DUMP_FILE_DELETED);
    expect(run.stderr).toMatch(
      /could not delete the dump: delete it with rm -- '[^']*\/ticketarena-dump\.[^/']+\/identity\.dump' && rmdir -- '[^']*\/ticketarena-dump\.[^/']+'$/m,
    );
  });

  it("prints only the quoted rmdir when it deleted a dump ls marks an ACL on but not its directory", () => {
    const dir = freshDumpDir();
    const run = runStubbed(
      { step: "dump", dumpDir: bashPath(dir) },
      { aclOn: "dump", failRmdir: true },
    );
    const left = readdirSync(dir);

    expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    expect(run.stdout).not.toContain("the dump is ");
    expect(run.stderr).toContain(DUMP_FILE_ACL);
    expect(run.stderr).not.toContain(DUMP_FILE_DELETED);
    expect(run.stderr).not.toContain("rm -- '");
    expect(run.stderr).toMatch(
      new RegExp(`${DUMP_DIR_LEFT} rmdir -- '[^']*/ticketarena-dump\\.[^/']+'$`, "m"),
    );
    expect(left).toHaveLength(1);
    expect(readdirSync(join(dir, left[0] ?? ""))).toEqual([]);
  });

  it("says to delete the new directory when it cannot remove one ls marks an ACL on", () => {
    const run = runStubbed({ step: "dump" }, { aclOn: "directory", failRemoval: true });

    expect(run.psqlCalls).toEqual([probeCall]);
    expect(run.stderr).toContain(DUMP_NEW_DIR_ACL);
    expect(run.stderr).toMatch(/: could not remove '[^']*\/ticketarena-dump\.[^/']+': delete it$/m);
  });

  describe("dump's ACL check on each platform", () => {
    /** Where the block reads an ACL: GNU's `+` after the mode, or macOS's entry lines under `@`. */
    const ACL_PLATFORMS = [
      { platform: "Linux with GNU ls", options: { uname: "Linux", lsVersion: "gnu" } },
      { platform: "macOS, behind the @ of an xattr", options: { uname: "Darwin", xattr: true } },
    ] as const;
    for (const { platform, options } of ACL_PLATFORMS) {
      it(`reads no password when ls shows an ACL on DUMP_DIR (${platform})`, () => {
        const dir = freshDumpDir();
        const run = runStubbed(
          { step: "dump", dumpDir: bashPath(dir) },
          { ...options, aclOn: "DUMP_DIR", input: "" },
        );

        expect(run.psqlCalls).toEqual([]);
        expect(run.stderr).toContain(DUMP_DIR_ACL);
        expect(run.stderr).not.toContain("no password read");
        expect(readdirSync(dir)).toEqual([]);
      });

      it(`removes the new directory when ls shows an ACL on it (${platform})`, () => {
        const dir = freshDumpDir();
        const run = runStubbed(
          { step: "dump", dumpDir: bashPath(dir) },
          { ...options, aclOn: "directory" },
        );

        expect(run.psqlCalls).toEqual([probeCall]);
        expect(run.stderr).toContain(DUMP_NEW_DIR_ACL);
        expect(readdirSync(dir)).toEqual([]);
      });

      it(`deletes the dump when ls shows an ACL on it (${platform})`, () => {
        const dir = freshDumpDir();
        const run = runStubbed(
          { step: "dump", dumpDir: bashPath(dir) },
          { ...options, aclOn: "dump" },
        );

        expect(run.stdout).not.toContain("the dump is ");
        expect(run.stderr).toContain(`${DUMP_FILE_ACL}, ${DUMP_FILE_DELETED}`);
        expect(readdirSync(dir)).toEqual([]);
      });
    }

    for (const { xattr, label } of [
      { xattr: true, label: "with" },
      { xattr: false, label: "without" },
    ]) {
      it(`dumps on macOS when ls -lde shows one line, ${label} the @ of an xattr`, () => {
        const run = runStubbed({ step: "dump" }, { uname: "Darwin", xattr });
        const listed = run.stderr.split("\n").filter((line) => line.startsWith("LS "));
        const written = printedDump(run.stdout) ?? "";

        expect(run.stdout).toContain("AFTER rc=0");
        expect(written).not.toBe("");
        // DUMP_DIR, then each directory above it from /, then the new directory and the dump.
        expect(listed).toEqual([
          `LS ${physicalDumpDir}`,
          ...pathFromRoot(physicalDumpDir)
            .slice(0, -1)
            .map((dir) => `LS ${dir}`),
          `LS ${written.replace(/\/identity\.dump$/, "")}`,
          `LS ${written}`,
        ]);
      });
    }

    it("reads no password on macOS when ls -lde shows an ACL on a directory above DUMP_DIR", () => {
      const above = physicalDumpDir.slice(0, physicalDumpDir.lastIndexOf("/")) || "/";
      const run = runStubbed({ step: "dump" }, { uname: "Darwin", aclAbove: above, input: "" });

      expect(run.psqlCalls).toEqual([]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(ancestorAcl(above));
      expect(run.stderr).not.toContain("no password read");
    });

    it("dumps on macOS when a directory above DUMP_DIR has only a deny entry, as home directories do", () => {
      const above = physicalDumpDir.slice(0, physicalDumpDir.lastIndexOf("/")) || "/";
      const run = runStubbed(
        { step: "dump" },
        { uname: "Darwin", aclAbove: above, aclEntries: [HOME_DENY_ENTRY] },
      );

      expect(run.stdout).toContain("AFTER rc=0");
      expect(printedDump(run.stdout)).toBeDefined();
      expect(run.stderr).not.toContain(ancestorAcl(above));
    });

    it("reads no password on macOS when a directory above DUMP_DIR has a deny and an allow entry", () => {
      const above = physicalDumpDir.slice(0, physicalDumpDir.lastIndexOf("/")) || "/";
      const run = runStubbed(
        { step: "dump" },
        {
          uname: "Darwin",
          aclAbove: above,
          aclEntries: [HOME_DENY_ENTRY, " 1: user:other allow add_file,delete_child"],
          input: "",
        },
      );

      expect(run.psqlCalls).toEqual([]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(ancestorAcl(above));
      expect(run.stderr).not.toContain("no password read");
    });

    it("reads no password on macOS when DUMP_DIR itself has only a deny entry", () => {
      const run = runStubbed(
        { step: "dump" },
        { uname: "Darwin", aclOn: "DUMP_DIR", aclEntries: [HOME_DENY_ENTRY], input: "" },
      );

      expect(run.psqlCalls).toEqual([]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(DUMP_DIR_ACL);
    });

    it("dumps on Linux when GNU ls marks no ACL", () => {
      const run = runStubbed({ step: "dump" }, { uname: "Linux", lsVersion: "gnu" });

      expect(run.stdout).toContain("AFTER rc=0");
      expect(printedDump(run.stdout)).toBeDefined();
    });

    for (const lsVersion of ["busybox", "uutils", "fail"] as const) {
      it(`reads no password on Linux when ls is not GNU coreutils (ls --version: ${lsVersion})`, () => {
        const run = runStubbed({ step: "dump" }, { uname: "Linux", lsVersion, input: "" });

        expect(run.psqlCalls).toEqual([]);
        expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
        expect(run.stderr).toContain(DUMP_NEEDS_GNU_LS);
        expect(run.stderr).not.toContain("no password read");
      });
    }

    it("says macOS's own ls must come first on PATH when ls -lde cannot list DUMP_DIR", () => {
      const run = runStubbed({ step: "dump" }, { uname: "Darwin", noE: true, input: "" });

      expect(run.psqlCalls).toEqual([]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(DUMP_NEEDS_MACOS_LS);
      expect(run.stderr).not.toContain("no password read");
    });

    // The stubbed block answers Linux off macOS by default, so every dump test there runs the GNU
    // check: the stub answers it, so the host's own ls (uutils' on Ubuntu 25.10, say) decides none.
    it("answers ls --version with a fixed GNU coreutils line by default, whatever the host's ls", () => {
      const run = runGuardedBash('command ls --version\necho "AFTER rc=$?"\n', "", undefined, {
        ls: lsScript(undefined),
      });

      expect(run.stdout).toBe(`${STUB_GNU_LS_VERSION}\nAFTER rc=0\n`);
    });

    it("takes a listing's mode from stat, not from the host's ls", () => {
      const dir = freshDumpDir();
      const run = runGuardedBash(
        `command ls -ld -- ${shellQuoted(bashPath(dir))}\necho "AFTER rc=$?"\n`,
        "",
        undefined,
        { ls: lsScript(undefined, { lsVersion: "fail" }) },
      );
      const mode = spawnSync(
        BASH,
        [
          "-c",
          `${shellQuoted(SYSTEM_STAT)} -c %A -- "$1" 2>/dev/null || ${shellQuoted(SYSTEM_STAT)} -f %Sp -- "$1"`,
          "bash",
          bashPath(dir),
        ],
        { encoding: "utf8" },
      ).stdout.trim();

      expect(mode).toMatch(/^d[-rwxsStT]{9}$/);
      // Git Bash's stat is synthetic, every directory drwxr-xr-x, while Node reports NTFS's
      // read-only flag (rw-rw-rw-): elsewhere both read the same mode bits.
      if (process.platform === "win32") {
        expect(mode).toBe("drwxr-xr-x");
      } else {
        expect(mode).toBe(modeString(statSync(dir).mode));
      }
      expect(run.stdout).toBe(`${mode} 1 owner group 0 Jan 1 00:00 ${bashPath(dir)}\nAFTER rc=0\n`);
    });
  });

  // On Linux an ACL that grants write shows in the group bits find reads, so no directory above
  // DUMP_DIR is listed: an ACL ls would mark on one stops nothing.
  it("lists DUMP_DIR, the new directory and the dump on Linux, no directory above, and dumps when ls marks no ACL on them", () => {
    const above = physicalDumpDir.slice(0, physicalDumpDir.lastIndexOf("/")) || "/";
    const run = runStubbed({ step: "dump" }, { uname: "Linux", aclAbove: above });
    const written = printedDump(run.stdout) ?? "";
    const listed = run.stderr.split("\n").filter((line) => line.startsWith("LS "));

    expect(run.stdout).toContain("AFTER rc=0");
    expect(written).not.toBe("");
    expect(listed).toEqual([
      `LS ${physicalDumpDir}`,
      `LS ${written.replace(/\/identity\.dump$/, "")}`,
      `LS ${written}`,
    ]);
  });

  // A real ACL, which the block sees only through ls: on Linux a default ACL (setfacl, which the
  // test requires there rather than skip), on macOS an inheritable one (chmod +a) next to an xattr,
  // whose @ is what ls -l shows instead of the ACL's +. Git Bash mounts
  // NTFS with noacl, so its ls marks no ACL even where an inheritable NTFS entry grants Everyone
  // read: asserted, as one more reason dump refuses Windows itself.
  it("refuses a DUMP_DIR with a real inherited or default ACL where ls can show one", () => {
    const dir = freshDumpDir();
    grantRealAcl(dir);
    const run = runStubbed(
      { step: "dump", dumpDir: bashPath(dir) },
      { input: "", realLs: realAclLs() },
    );

    if (process.platform === "win32") {
      expect(run.stderr).not.toContain(DUMP_DIR_ACL);
      expect(run.stderr).toContain("no password read");
    } else {
      expect(run.psqlCalls).toEqual([]);
      expect(run.stderr).toContain(DUMP_DIR_ACL);
      expect(run.stderr).not.toContain("no password read");
    }
  });

  it("states the tools the gate needs locally in README.md, beside the commands that run it", () => {
    const readme = readFileSync(resolve(repoRoot, "README.md"), "utf8").replace(/\s+/g, " ");

    expect(readme).toContain(README_TEST_PREREQUISITES);
    expect(readme.indexOf(README_TEST_PREREQUISITES)).toBeGreaterThan(
      readme.indexOf("pnpm run verify:gate"),
    );
  });

  it("asks the uname on PATH, not a shell function named uname in the parent shell", () => {
    const refused = runStubbed(
      { step: "dump" },
      { uname: "UCRT64_NT-10.0-19045", unameFunction: "Linux" },
    );
    expect(refused.psqlCalls).toEqual([]);
    expect(refused.stderr).toContain(`${DUMP_OFF_PLATFORM} "UCRT64_NT-10.0-19045"`);

    const allowed = runStubbed({ step: "dump" }, { uname: "Linux", unameFunction: "MINGW64_NT" });
    expect(allowed.stdout).toContain("AFTER rc=0");
  });

  it("runs no pg_dump and reads no password when uname fails (STEP='dump')", () => {
    const run = runStubbed({ step: "dump" }, { uname: null });

    expect(run.psqlCalls).toEqual([]);
    expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    expect(run.stderr).toContain("cannot tell the platform with uname -s: stop");
  });

  it("runs no pg_dump and reads no password when uname -r fails (STEP='dump')", () => {
    const run = runStubbed({ step: "dump" }, { unameRelease: null });

    expect(run.psqlCalls).toEqual([]);
    expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    expect(run.stderr).toContain("cannot tell the kernel release with uname -r: stop");
    expect(run.stderr).not.toContain("no password read");
  });

  it("still runs restore and the runbooks where uname -s says Windows: they only read the dump", () => {
    const load = runStubbed({ step: "restore" }, { uname: "MINGW64_NT-10.0-19045" });
    expect(load.psqlCalls).toEqual([probeCall, restoreCall]);
    expect(load.stdout).toContain("AFTER rc=0");

    const runbookRun = runStubbed({ step: "3" }, { uname: "MINGW64_NT-10.0-19045" });
    expect(runbookRun.psqlCalls).toEqual([probeCall, runbookCall(RUNBOOK)]);
    expect(runbookRun.stdout).toContain("AFTER rc=0");
  });

  // With the system's own uname the outcome depends on the platform: asserted on it, not skipped.
  it("refuses dump with the system's own uname on Windows and under WSL and runs it elsewhere", () => {
    const run = runStubbed({ step: "dump" }, { uname: REAL_UNAME });

    if (process.platform === "win32") {
      expect(run.psqlCalls).toEqual([]);
      expect(run.stderr).toContain(DUMP_OFF_PLATFORM);
    } else if (HOST_IS_WSL) {
      expect(run.psqlCalls).toEqual([]);
      expect(run.stderr).toContain(DUMP_UNDER_WSL);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    } else {
      expect(run.stderr).not.toContain(DUMP_OFF_PLATFORM);
      expect(run.stdout).toContain("AFTER rc=0");
    }
  });

  it("dumps into a DUMP_DIR whose path holds a space, and restore reads the path it prints", () => {
    const spaced = join(dumpRoot, "with space");
    mkdirSync(spaced);
    const dump = runStubbed({ step: "dump", dumpDir: bashPath(spaced) });
    const written = printedDump(dump.stdout);

    expect(dump.stdout).toContain("AFTER rc=0");
    expect(written, dump.stdout).toMatch(/\/with space\/ticketarena-dump\.[^/]+\/identity\.dump$/);

    const load = runStubbed({ step: "restore", dumpFile: written ?? "" });

    expect(load.psqlCalls).toEqual([
      probeCall,
      restoreCall.replace(` -- ${DUMP_FILE} `, ` -- ${written} `),
    ]);
    expect(load.stdout).toContain("AFTER rc=0");
  });

  it("needs no DUMP_DIR or DUMP_FILE for the runbooks and the operator's sessions", () => {
    const run = runStubbed({ step: "3", dumpDir: null, dumpFile: null });

    expect(run.psqlCalls).toEqual([probeCall, runbookCall(RUNBOOK)]);
    expect(run.stdout).toContain("AFTER rc=0");
  });

  const invalidRecords = [
    ["the host left as its placeholder", { host: null }, "is empty or a placeholder"],
    ["the database left as its placeholder", { database: null }, "is empty or a placeholder"],
    ["the role left as its placeholder", { role: null }, "is empty or a placeholder"],
    ["an empty database", { database: "" }, "is empty or a placeholder"],
    ...RECORD_BAD_CHARACTERS.flatMap((bad) =>
      (
        [
          ["host", { host: `new${bad}cluster.example.test` }],
          ["database", { database: `ticket${bad}arena` }],
          ["role", { role: `ap${bad}p` }],
        ] as const
      ).map(
        ([field, values]) =>
          [
            `${JSON.stringify(bad)} in the ${field}`,
            values,
            "holds a character a URL reads differently",
          ] as const,
      ),
    ),
  ] as const;
  for (const [why, values, problem] of [
    ...(["3", "dump", "restore"] as const).flatMap((step) =>
      invalidRecords.map(
        ([record, fields, kind]) =>
          [
            `${record} (STEP='${step}')`,
            { ...fields, step },
            `RECORD_HOST, RECORD_DB or DB_ROLE ${kind}: stop`,
          ] as const,
      ),
    ),
    [
      "the step left as its placeholder",
      {},
      "STEP is neither dump, restore, 3, 4, session nor old-password: stop",
    ],
    [
      "an unknown step",
      { step: "5" },
      "STEP is neither dump, restore, 3, 4, session nor old-password: stop",
    ],
  ] as const) {
    it(`runs no psql, pg_dump or pg_restore and reads no password with ${why}`, () => {
      const run = runStubbed(values);

      expect(run.psqlCalls).toEqual([]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(problem);
      expect(run.stderr).not.toContain("no password read");
    });
  }

  // `compgen -e` lists one name per line; a loop that split that list on the caller's IFS would
  // clear nothing (and the re-check would find nothing) under an IFS without a newline, and a
  // password ending in an IFS character could lose it.
  for (const ifs of ["G", ""]) {
    it(`clears every inherited PG* variable and keeps the typed password when the parent shell set IFS to ${JSON.stringify(ifs)}`, () => {
      for (const [step, expected] of [
        ["3", [probeCall, runbookCall(RUNBOOK)]],
        ["dump", [probeCall, expect.stringMatching(dumpCallPattern)]],
      ] as const) {
        const run = runStubbed({ step }, { ifs, password: PASSWORD_ENDING_IN_G });

        expect(run.psqlCalls, step).toEqual(expected);
        expect(run.stdout, step).toContain("AFTER rc=0");
      }
    });
  }

  // `unset` cannot drop a readonly variable, and the block does not stop on its failure, so only
  // a second listing shows that a PG* variable is still exported to psql.
  for (const name of ["PGHOSTADDR", "PGSERVICE"] as const) {
    it(`runs no psql and reads no password when the parent shell made ${name} readonly and exported`, () => {
      const run = runStubbed({ step: "3" }, { readonlyPg: name });

      expect(run.psqlCalls).toEqual([]);
      expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
      expect(run.stderr).toContain(`${name} is still exported, so it may be readonly: stop`);
      expect(run.stderr).not.toContain("no password read");
    });
  }

  it('still stops on a readonly exported PG* variable when the parent shell set IFS to "G"', () => {
    const run = runStubbed({ step: "dump" }, { readonlyPg: "PGHOST", ifs: "G" });

    expect(run.psqlCalls).toEqual([]);
    expect(run.stdout).toMatch(/AFTER rc=[1-9]\d*/);
    expect(run.stderr).toContain("PGHOST is still exported, so it may be readonly: stop");
  });

  it("says in deployment.md and the learning note why it lists the exported variables again", () => {
    expect(docText(DEPLOYMENT_DOC).replace(/\s+/g, " ")).toContain(
      "stops if `compgen -e` still lists a `PG*` name afterwards (`unset` cannot drop a readonly variable, and its failure does not stop the block)",
    );
    expect(docText(LEARNING_NOTE).replace(/\s+/g, " ")).toContain(
      "megáll, ha a `compgen -e` utána is listáz `PG*` nevet (az `unset` a readonly változót nem tudja törölni, és a hibája nem állítja meg a blokkot)",
    );
  });

  for (const input of ["", "\n"]) {
    it(`runs no psql when it reads no password (${JSON.stringify(input)} on stdin)`, () => {
      const run = runStubbed({ step: "3" }, { input });

      expect(run.psqlCalls).toEqual([]);
      expect(run.stderr).toContain("no password read: stop");
    });
  }

  it("is the block the docs send the runbooks and the operator's checks to", () => {
    const block = recordPsqlBlock();
    for (const line of [
      RECORD_PSQL_URL,
      DATABASE_PROBE,
      PSQL_COMMAND,
      TOKEN_COMMAND,
      SESSION_COMMAND,
      DUMP_COMMAND,
      RESTORE_COMMAND,
      "while IFS= read -r name; do",
      "IFS= read -rs PGPASSWORD",
      "IFS= read -rs OLD_PASSWORD",
      'resolved=$(cd -P -- "$parent" && pwd -P && printf x) ||',
      `resolved=\${resolved%?x}`,
      'if [ "$dir" -ef . ]; then',
      'mktemp -d "$resolved/ticketarena-dump.XXXXXXXX"',
      '*"password authentication failed for user \\"$DB_ROLE\\""*|*"password authentication failed for user \'$DB_ROLE\'"*) ;;',
      "os=$(command uname -s) ||",
      "Linux|Darwin) ;;",
      "release=$(command uname -r) ||",
      "*[Mm]icrosoft*) under_wsl=yes ;;",
      WSL_INTEROP_LINE,
      `if [ -n "\${WSL_DISTRO_NAME-}" ] || [ -e "$wsl_interop" ]; then under_wsl=yes; fi`,
      '[ -O "$resolved" ] ||',
      'writable=$(find "$resolved" -maxdepth 0 \\( -perm -020 -o -perm -002 \\)) ||',
      "ticketarena-dump.*) ;;",
      '[ ! -L "$path" ] ||',
      '[ -f "$DUMP_FILE" ] && [ ! -L "$DUMP_FILE" ] ||',
      `rm -- '\${DUMP_FILE//\\'/$quote}' && rmdir -- '\${dump_dir//\\'/$quote}'`,
    ]) {
      expect(block, line).toContain(line);
    }
    // xtrace goes off before anything can expand a password or a URL.
    expect(block.startsWith("(\n  set +x\n")).toBe(true);
    expect(block).not.toContain("*28P01*");
    expect(block).not.toContain("rm -r");
    expect(block).not.toContain("for name in $exported");
    expect(block).not.toContain('"$PWD"/*');
    // The old password is read before the new one, which the probe then uses.
    expect(block.indexOf("IFS= read -rs OLD_PASSWORD")).toBeLessThan(
      block.indexOf("IFS= read -rs PGPASSWORD"),
    );
    // Windows is refused before anything else of dump's checks, and so before the password.
    expect(block).not.toContain("MINGW");
    expect(block).not.toMatch(/(?<!command )uname -[sr]\)/);
    expect(block.indexOf("os=$(command uname -s) ||")).toBeLessThan(
      block.indexOf("name=DUMP_DIR path=$DUMP_DIR"),
    );
    // WSL is refused as a whole, before DUMP_DIR is looked at and so before the password: no
    // mount prefix decides it, since a drive can be mounted anywhere.
    expect(block).not.toContain("wsl_mounts");
    expect(block).not.toContain("/mnt/");
    expect(block.indexOf("*[Mm]icrosoft*)")).toBeGreaterThan(
      block.indexOf("release=$(command uname -r) ||"),
    );
    expect(block.indexOf("*[Mm]icrosoft*)")).toBeLessThan(
      block.indexOf("name=DUMP_DIR path=$DUMP_DIR"),
    );
    expect(block.indexOf('if [ -n "$under_wsl" ]; then')).toBeLessThan(
      block.indexOf("name=DUMP_DIR path=$DUMP_DIR"),
    );
    // The dump and its directory are created readable by the operator's user alone.
    expect(block.indexOf("umask 077")).toBeGreaterThan(-1);
    expect(block.indexOf("umask 077")).toBeLessThan(block.indexOf("mktemp -d"));
    expect(block.indexOf("mktemp -d")).toBeLessThan(block.indexOf(DUMP_COMMAND));
    // The probe comes before every runbook, the dump and the load.
    for (const command of [
      PSQL_COMMAND,
      TOKEN_COMMAND,
      SESSION_COMMAND,
      DUMP_COMMAND,
      RESTORE_COMMAND,
    ]) {
      expect(block.indexOf(DATABASE_PROBE)).toBeLessThan(block.indexOf(command));
    }
    for (const doc of DOCS) {
      expect(docText(doc), doc).toContain(`(${RECORD_PSQL_LINK})`);
    }
    const raw = readFileSync(resolve(repoRoot, DEPLOYMENT_DOC), "utf8");
    const prose = raw.slice(raw.indexOf(RECORD_PSQL_HEADING)).replace(/\s+/g, " ");
    for (const sentence of [
      ...RECORD_PSQL_TLS_PROSE,
      "These two command lines are conservative and not verified against Neon:",
      "The block reads the list of `compgen -e` one name per line (`while IFS= read -r name`) and the password with `IFS= read -rs`, so neither the clearing, its re-check nor the password depends on the caller's `IFS`.",
      "A record value or role holding `?`, `/`, `@`, `#`, `,`, `:`, `&`, `%` or whitespace stops it too, before it reads the password.",
      "`dump` takes `DUMP_DIR`, an existing directory outside the checkout, and `restore` takes `DUMP_FILE`, the dump's path; each stops before it reads the password unless that path starts with `/`, holds no control character and no `..` component, names an existing directory (for `restore`, the file's directory) and, once `cd -P` and `pwd -P` have resolved every link in it, is neither the current directory, the recovery checkout's root, nor under it, compared by identity (`-ef`) on each directory up to `/`, so another name of the checkout does not hide it (the tests cover a symbolic link, a junction on Windows; another name such as a bind mount of the checkout is not tested):",
      "`dump` sets `umask 077`, creates a new directory under `DUMP_DIR` with `mktemp -d`, which never reuses an existing one, and has `pg_dump` write `identity.dump` into it, so it overwrites nothing",
      "`dump` stops unless `pg_dump` left a regular file there, not a link, and then prints the dump's path, which `restore` takes as `DUMP_FILE`,",
      "and the dump's cleanup command, `rm -- '<dump file>' && rmdir -- '<its directory>'`, with both paths written out and quoted for bash.",
      "Once the restore is verified, when the apps run on the new cluster, delete the dump with that printed command: it removes the one file and its then empty directory, and nothing else.",
      "`dump` also stops before it reads the password unless your user owns `DUMP_DIR` (`[ -O ]`) and neither its group nor others may write to it (`find -perm`), since whoever can write there could swap the dump's directory for their own.",
      DUMP_PATH_PROSE,
      ...DUMP_ANCESTOR_ACL_PROSE,
      "Each also stops before it reads the password when the resolved path holds a control character, since a link can lead a clean typed path to a name with a newline.",
      "The block keeps a newline at the end of that name too: command substitution strips every trailing newline from `pwd -P`'s output, which would turn such a name into its sibling without the newline, so it appends a sentinel `x` and removes only that and the newline `pwd` adds.",
      ...DUMP_WINDOWS_PROSE,
      ...DUMP_ACL_PROSE,
      "`restore` also stops before it reads the password when `DUMP_FILE` ends in `/`, is a symbolic link, or lies in a directory whose name does not match `ticketarena-dump.*`, the template of the directories `dump` makes.",
      "Its first command is `set +x`, as in the bring-back blocks, so a shell that traces commands (`set -x`) does not print a password or a URL the block expands.",
      'the session queries of step 4, the old-password check of step 4 and the operator\'s sessions of step 1 of "Bring them back" run only through this block',
      "`old-password` reads the old password and then the new one, both with `IFS= read -rs`, and first connects with the new one on the record's direct host and on its `-pooler` host, `<first label>-pooler.<rest>`, as the web block derives it: each must return the recorded database.",
      "Only then does it try the old password on each, with psql's error captured and never printed, and it passes only when both fail with a refusal of the password for the block's role, as Postgres words it, `password authentication failed for user \"$DB_ROLE\"`, or as Neon's TCP proxy words it for a wrong SCRAM password, `password authentication failed for user '$DB_ROLE'` (sent as an `ERROR`, `AuthError::PasswordFailed` in Neon's proxy source).",
      "The whole quoted role must match, so a refusal for `'app28P01'` is not one for `app`.",
      "If a host name resolves to several addresses, the check proves a refusal only on the address psql reached for the direct and for the pooled endpoint, not on every address the names resolve to: once libpq gets an authentication failure from one address, it does not try the others.",
      "It stops when the old password connects and on any other failure, a host name that does not resolve, a TLS error or any other server error among them.",
      "psql's error carries no SQLSTATE, so the block matches the English text of the message: any other text stops it, a localized message included, and neither form is verified against a live Neon endpoint.",
      "Under password authentication Postgres refuses a role that does not exist with the same message, so the refusal cannot rule out a wrong role: the new password's connection as that role on both endpoints is what does.",
      "The check proves only that the string typed as the old password is refused; step 4 says where to copy it from.",
    ]) {
      expect(prose, sentence).toContain(sentence);
    }
    for (const stale of [
      "SQLSTATE `28P01`",
      "a missing role (`28000`)",
      "the match is not verified against Neon's proxy or its pooler",
      "so there the check refuses nothing",
      `rm -r -- "\${DUMP_FILE%/*}"`,
      "a refusal on any one of them counts: an address that accepts the old password still makes psql succeed",
      ...DUMP_WSL_PREFIX_STALE,
      "as GNU and macOS `ls` do",
      "The ownership half of the check is not tested",
      ...DUMP_HOME_REFUSED_STALE,
    ]) {
      expect(prose, stale).not.toContain(stale);
    }
    const passing = raw.slice(raw.indexOf(PASSWORD_HEADING), raw.indexOf(RECORD_PSQL_HEADING));
    expect(passing).not.toContain("the checks in step 4");
    expect(prose).not.toContain("?sslmode=require");
    expect(docText(RECOVERY_DOC).replace(/\s+/g, " ")).toContain(
      "On a logical restore these runbooks run only through the record-bound psql block, [Running psql on the recorded target](../operations/deployment.md#running-psql-on-the-recorded-target), never on a typed URL.",
    );
    const section = logicalRestoreSection().replace(/\s+/g, " ");
    expect(section).toContain(
      "opened with the record-bound psql block and `STEP='session'` ([Running psql on the recorded target](#running-psql-on-the-recorded-target))",
    );
  });

  // The block run with the real psql the runbook tests use, its parent environment pointing libpq
  // elsewhere. On the compose endpoint (CI) psql runs in the container: a `psql` function passes it
  // exactly the PG* variables exported where the block calls it, by name, so an inherited one the
  // block failed to drop would reach it, and gives it the `-f` file on stdin. The fixture's Postgres
  // has no TLS, so the block's TLS settings are the one text the test changes (and, off the compose
  // endpoint, the port it appends to the host, since the record holds no port). `control` runs,
  // instead of the block, a psql on the same URL with the right password that keeps the inherited
  // variables: it must fail, or the test would prove nothing.
  function realRun(url: string, step: string, input: string, dumpPath?: string) {
    const fixture = pgTarget(url);
    const onCompose = isComposeEndpoint(fixture.host, fixture.port);
    const missing = onCompose ? [] : missingHostTools(step);
    if (missing.length > 0) {
      throw new Error(
        `TEST_DATABASE_URL (${fixture.host}:${fixture.port}) is not the docker-compose endpoint and ${missing.join(", ")} is not on PATH`,
      );
    }
    const composeExec = `docker compose -f '${resolve(repoRoot, "docker-compose.yml").replaceAll("\\", "/")}' exec -T "\${envs[@]}" postgres`;
    const compose = `${composeExec} psql "\${args[@]}"`;
    const wrapper = [
      "psql() {",
      '  local envs=() args=() input="" probe="" name',
      '  for name in $(compgen -e); do case "$name" in PG*) envs+=(-e "$name") ;; esac; done',
      "  while [ $# -gt 0 ]; do",
      '    case "$1" in',
      "      -f) input=$2; args+=(-f -); shift 2 ;;",
      '      -c) probe=1; args+=("$1" "$2"); shift 2 ;;',
      '      *) args+=("$1"); shift ;;',
      "    esac",
      "  done",
      `  if [ -n "$input" ]; then ${compose} < "$input"`,
      `  elif [ -n "$probe" ]; then ${compose} < /dev/null`,
      `  else ${compose}; fi`,
      "}",
      // pg_dump writes the file through stdout, pg_restore reads it from stdin: the file stays on
      // this side of the container, where the block names it.
      "pg_dump() {",
      '  local envs=() args=() file="" name arg',
      '  for name in $(compgen -e); do case "$name" in PG*) envs+=(-e "$name") ;; esac; done',
      `  for arg in "$@"; do case "$arg" in --file=*) file=\${arg#--file=} ;; *) args+=("$arg") ;; esac; done`,
      `  ${composeExec} pg_dump "\${args[@]}" > "$file"`,
      "}",
      "pg_restore() {",
      '  local envs=() args=() file="" name arg',
      '  for name in $(compgen -e); do case "$name" in PG*) envs+=(-e "$name") ;; esac; done',
      '  for arg in "$@"; do case "$arg" in --) ;; --*) args+=("$arg") ;; *) file=$arg ;; esac; done',
      `  ${composeExec} pg_restore "\${args[@]}" < "$file"`,
      "}",
    ].join("\n");
    const host = onCompose ? "localhost" : `${fixture.host}:${fixture.port}`;
    const body =
      step === "control"
        ? `read -rs PGPASSWORD; export PGPASSWORD\npsql "postgresql://${fixture.user}@${host}/${fixture.database}?sslmode=disable" -X -A -t -c 'SELECT current_database()'`
        : fixtureRecordBlock(fixture, onCompose, step, dumpPath);
    const dir = mkdtempSync(join(tmpdir(), "record-psql-"));
    try {
      const scriptPath = join(dir, "block.sh");
      // `dump` refuses Windows and WSL, where it cannot keep the dump private; a uname script ahead
      // on PATH answers Linux there (the block's `command uname` skips functions) so the real
      // pg_dump and pg_restore path stays tested on every platform.
      let platform = "";
      if (HOST_REFUSES_DUMP) {
        const bin = join(dir, "bin");
        mkdirSync(bin);
        writeFileSync(join(bin, "uname"), unameScript("Linux"));
        chmodSync(join(bin, "uname"), 0o755);
        platform = `PATH=${shellQuoted(bashPath(bin))}:"$PATH"`;
      }
      writeFileSync(scriptPath, `${platform}\n${onCompose ? wrapper : ""}\n${body}\n`);
      // Git Bash turns a `/c/…` argument into `C:/…` for a native Windows program, as a host
      // pg_dump.exe or pg_restore.exe needs, unless MSYS_NO_PATHCONV is set: only the compose
      // wrapper, which hands docker its arguments verbatim, turns the conversion off.
      const env: NodeJS.ProcessEnv = { ...process.env, ...MISLEADING_LIBPQ };
      delete env["MSYS_NO_PATHCONV"];
      // A WSL host exports it; the block would refuse dump on it, which the uname stub cannot undo.
      delete env["WSL_DISTRO_NAME"];
      return spawnWithStdin(BASH, [scriptPath.replaceAll("\\", "/")], input, {
        encoding: "utf8",
        cwd: repoRoot,
        env: onCompose ? { ...env, MSYS_NO_PATHCONV: "1" } : env,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("probes and reaches the fixture's database through real psql although PGHOST, PGSERVICE, PGDATABASE and others point elsewhere", () => {
    const fixture = pgTarget(database.url);
    const run = realRun(
      database.url,
      "session",
      `${fixture.password}\nSELECT current_database();\n`,
    );

    expect(run.error).toBeUndefined();
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout.split("\n")).toContain(` ${fixture.database}`);
  });

  it("would not reach it with those variables left in place: the positive control", () => {
    const fixture = pgTarget(database.url);
    const run = realRun(database.url, "control", `${fixture.password}\n`);

    expect(run.error).toBeUndefined();
    expect(run.status).not.toBe(0);
    // Refused for an inherited variable, not for the password or a missing psql.
    expect(run.stderr).toMatch(/runbook-wrong-service|pg_service\.conf|not-an-address|6543/);
  });

  const restored = setupTestDatabase();

  it("runs step 3's runbook through real psql on the record, after which its check returns 0 and 0", async () => {
    const fixture = pgTarget(restored.url);
    const db = new pg.Client({ connectionString: restored.url });
    await db.connect();
    try {
      const pending = "40000000-0000-4000-8000-000000000019";
      await db.query(
        `INSERT INTO identity.users (id, email, "passwordHash", "createdAt")
         VALUES ('30000000-0000-4000-8000-000000000019', 'record@example.com', 'h', now())`,
      );
      await db.query(
        `INSERT INTO identity.outbox_events (id, "aggregateType", "aggregateId", "eventType", payload)
         VALUES ($1, 'password_reset_request', $2, 'user.password_reset_request_received', '{}')`,
        [pending, pending],
      );

      const run = realRun(restored.url, "3", `${fixture.password}\n`);

      expect(run.error).toBeUndefined();
      expect(run.status).toBe(0);
      expect((await db.query(VERIFICATION_QUERY)).rows).toEqual([
        { unfrozen_accounts: "0", undecided_requests: "0" },
      ]);
    } finally {
      await db.end();
    }
  });

  const source = setupTestDatabase();
  const target = setupEmptyTestDatabase();

  it("dumps the source record's database and loads it into the target record's, through real pg_dump and pg_restore", async () => {
    const userId = "30000000-0000-4000-8000-000000000029";
    const sourceDb = new pg.Client({ connectionString: source.url });
    await sourceDb.connect();
    try {
      await sourceDb.query(
        `INSERT INTO identity.users (id, email, "passwordHash", "createdAt")
         VALUES ($1, 'dumped@example.com', 'h', now())`,
        [userId],
      );
    } finally {
      await sourceDb.end();
    }
    const dir = mkdtempSync(join(tmpdir(), "record-dump-"));
    try {
      const dump = realRun(source.url, "dump", `${pgTarget(source.url).password}\n`, dir);
      expect(dump.error).toBeUndefined();
      expect(dump.stderr).toBe("");
      expect(dump.status).toBe(0);
      const dumpFile = /^the dump is (.+): set it as DUMP_FILE for STEP='restore'$/m.exec(
        dump.stdout,
      )?.[1];
      expect(dumpFile, dump.stdout).toBeDefined();

      const load = realRun(
        target.url,
        "restore",
        `${pgTarget(target.url).password}\n`,
        dumpFile ?? "",
      );
      expect(load.error).toBeUndefined();
      expect(load.stderr).toBe("");
      expect(load.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const targetDb = new pg.Client({ connectionString: target.url });
    await targetDb.connect();
    try {
      expect(
        (await targetDb.query("SELECT email FROM identity.users WHERE id = $1", [userId])).rows,
      ).toEqual([{ email: "dumped@example.com" }]);
    } finally {
      await targetDb.end();
    }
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
      "Check that the old password is refused on both endpoints, the direct host and the `-pooler` host, with the record-bound block and `STEP='old-password'`, on the old cluster's record and the role.",
      "With the **new** password, after the restart, list every role that has a session again",
      "a count of 0 says nothing about pooled clients without the compute restart",
    ]) {
      expect(section, step).toContain(step);
    }
    // The restart comes before the old-password check and the counts, which must see its result.
    const restart = section.indexOf("restart the old cluster's compute");
    expect(restart).toBeGreaterThan(-1);
    expect(section.indexOf("`STEP='old-password'`", restart)).toBeGreaterThan(restart);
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
