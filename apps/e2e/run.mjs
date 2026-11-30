// `pnpm verify:e2e`: the browser end-to-end suite against the production build.
//
// Needs Docker, the compose services (`pnpm infra:up`) and a build (`pnpm verify:build`). Each run
// is isolated, so concurrent runs (two worktrees, a devflow run beside a manual one) cannot
// destroy each other and none touches `pnpm dev:local`'s data:
// - its own database `ticketarena_e2e_<run id>` on the compose Postgres, created from the
//   migrations and the seed and dropped at the end;
// - its own Redis, Upstash-compatible REST proxy and NATS JetStream server: throwaway containers
//   of the compose images on a network of their own, removed at the end, so its waiting-room keys,
//   metrics and messages go with them;
// - free ports for the web app and the worker, unless E2E_WEB_PORT / E2E_WORKER_PORT are set;
// - fresh throwaway secrets.
// The run id is DEVFLOW_RUN (when devflow runs the check) plus a random suffix. Every container,
// network and database carries its owner (host/platform/pid); a run first removes those whose
// owner on this host has exited, so a run killed outright (timeout, `taskkill /F`) is cleaned up
// by the next one. SIGINT/SIGTERM/SIGHUP clean up at once. E2E_REDIS_URL / E2E_NATS_URL point a
// run at existing servers instead, which it then neither cleans nor removes.
//
// One checkout runs one E2E at a time: the build, the screenshots and the Playwright report live
// in the checkout. Screenshots and their screenshots.json go to DEVFLOW_ARTIFACTS_DIR when devflow
// runs the check, otherwise to apps/e2e/artifacts/. Arguments are passed on to `playwright test`.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  DATABASE_PREFIX,
  databaseName,
  imageOf,
  isStale,
  legacyContainerOwner,
  OWNER_LABEL,
  ownerTag,
  RESOURCE_PREFIX,
  runId,
} from "./isolation.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const say = (message) => process.stdout.write(`verify:e2e: ${message}\n`);

/** A failure already explained in its message; the run cleans up and exits 1. */
class Failure extends Error {}
const fail = (message) => {
  throw new Failure(message);
};

const self = { hostname: hostname(), platform: process.platform };
const owner = ownerTag({ ...self, pid: process.pid });
const id = runId({ devflowRun: process.env.DEVFLOW_RUN, random: randomBytes(4).toString("hex") });
const database = databaseName(id);
const network = `${RESOURCE_PREFIX}${id}`;
const adminUrl = new URL(
  process.env.E2E_ADMIN_DATABASE_URL ??
    "postgresql://ticketarena:ticketarena@localhost:55432/postgres",
);
const databaseUrl = new URL(adminUrl);
databaseUrl.pathname = `/${database}`;
const artifactsDir = resolve(process.env.DEVFLOW_ARTIFACTS_DIR ?? join(here, "artifacts"));

const docker = (...args) => spawnSync("docker", args, { encoding: "utf8" });
const lines = (text) => (text ?? "").split(/\r?\n/).filter((line) => line.trim() !== "");

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error.code === "EPERM";
  }
}

async function withAdmin(work) {
  const admin = new pg.Client({ connectionString: adminUrl.href });
  try {
    await admin.connect();
  } catch (error) {
    fail(`cannot reach Postgres (is \`pnpm infra:up\` running?): ${error.message}`);
  }
  try {
    return await work(admin);
  } finally {
    await admin.end().catch(() => undefined);
  }
}

/** Undo steps for what this run created, newest last; run once, on success, failure or signal. */
const undo = [];
let cleaning;
function cleanUp() {
  cleaning ??= (async () => {
    while (undo.length > 0) {
      const step = undo.pop();
      try {
        await step();
      } catch (error) {
        console.warn(`verify:e2e: a cleanup step failed: ${error.message}`);
      }
    }
  })();
  return cleaning;
}

/** This run's containers and network, by label: the synchronous last resort on exit. */
function removeOwnDockerResources() {
  const filter = `label=${OWNER_LABEL}=${owner}`;
  const containers = lines(docker("ps", "--all", "--quiet", "--filter", filter).stdout);
  if (containers.length > 0) {
    docker("rm", "--force", "--volumes", ...containers);
  }
  const networks = lines(docker("network", "ls", "--quiet", "--filter", filter).stdout);
  if (networks.length > 0) {
    docker("network", "rm", ...networks);
  }
}

/** `name<TAB>owner` rows of a `docker ... --format` listing, limited to e2e resources. */
function listed(output) {
  return lines(output)
    .map((line) => line.split("\t"))
    .filter(([name]) => name.startsWith(RESOURCE_PREFIX))
    .map(([name, tag]) => ({ name, tag: tag ?? "" }));
}

/** Removes containers, networks and databases left by runs on this host that have exited. */
async function removeStaleResources() {
  const format = `{{.Names}}\t{{.Label "${OWNER_LABEL}"}}`;
  const containers = listed(
    docker("ps", "--all", "--filter", `name=${RESOURCE_PREFIX}`, "--format", format).stdout,
  )
    .filter(({ name, tag }) => {
      const tagOrLegacy = tag === "" ? (legacyContainerOwner(name, self) ?? "") : tag;
      return isStale(tagOrLegacy, self, isAlive);
    })
    .map(({ name }) => name);
  if (containers.length > 0) {
    say(`removing containers of exited runs: ${containers.join(", ")}`);
    docker("rm", "--force", "--volumes", ...containers);
  }
  const networks = listed(
    docker(
      "network",
      "ls",
      "--filter",
      `label=${OWNER_LABEL}`,
      "--format",
      format.replace(".Names", ".Name"),
    ).stdout,
  )
    .filter(({ tag }) => isStale(tag, self, isAlive))
    .map(({ name }) => name);
  if (networks.length > 0) {
    say(`removing networks of exited runs: ${networks.join(", ")}`);
    docker("network", "rm", ...networks);
  }
  await withAdmin(async (admin) => {
    const { rows } = await admin.query(
      `select datname, shobj_description(oid, 'pg_database') as tag
         from pg_database where starts_with(datname, $1)`,
      [DATABASE_PREFIX],
    );
    for (const row of rows) {
      const tag = (row.tag ?? "").replace(`${OWNER_LABEL}=`, "");
      if (isStale(tag, self, isAlive)) {
        say(`dropping the database of an exited run: ${row.datname}`);
        await admin.query(`drop database if exists "${row.datname}" with (force)`);
      }
    }
  });
}

async function createDatabase() {
  say(`creating the ${database} database`);
  await withAdmin(async (admin) => {
    await admin.query(`create database "${database}"`);
    undo.push(() =>
      withAdmin(async (cleanup) => {
        await cleanup.query(`drop database if exists "${database}" with (force)`);
        say(`dropped the ${database} database`);
      }),
    );
    // The owner lets a later run drop this database if this one is killed before its cleanup.
    const comment = `${OWNER_LABEL}=${owner}`.replaceAll("'", "''");
    await admin.query(`comment on database "${database}" is '${comment}'`);
  });
}

/** `fixed` when set, otherwise a TCP port that is free right now. */
async function port(fixed) {
  if (fixed !== undefined && fixed !== "") {
    return fixed;
  }
  return await new Promise((done, failed) => {
    const server = createServer();
    server.once("error", failed);
    server.listen(0, () => {
      const address = server.address();
      server.close(() => done(String(typeof address === "object" ? address?.port : address)));
    });
  });
}

async function waitFor(what, probe) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await probe().catch(() => false)) {
      return;
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  fail(`${what} did not become ready`);
}

/** Starts one service container on the run's network; returns how to read its host ports. */
function startContainer(service, labels, args) {
  const name = `${network}-${service}`;
  const started = docker(
    "run",
    "--detach",
    "--name",
    name,
    ...labels,
    "--network",
    network,
    ...args,
  );
  // Registered even when `docker run` fails: it may have created the container anyway.
  undo.push(() => docker("rm", "--force", "--volumes", name));
  if (started.status !== 0) {
    fail(`cannot start the ${service} container: ${started.stderr.trim()}`);
  }
  return (inner) => lines(docker("port", name, `${inner}/tcp`).stdout)[0];
}

async function startRedis(image, labels) {
  const redis = startContainer("redis", labels, [
    "--publish",
    "127.0.0.1::6379",
    image("redis"),
    "redis-server",
    "--save",
    "",
    "--appendonly",
    "no",
  ]);
  const rest = startContainer("redis-http", labels, [
    "--publish",
    "127.0.0.1::80",
    "--env",
    "SRH_MODE=env",
    "--env",
    "SRH_TOKEN=ticketarena",
    "--env",
    `SRH_CONNECTION_STRING=redis://${network}-redis:6379`,
    image("hiett/serverless-redis-http"),
  ]);
  const urls = { redis: `redis://${redis(6379)}`, redisRest: `http://${rest(80)}` };
  // An authenticated PING through the proxy proves both Redis and the proxy are up.
  await waitFor("the Redis containers", async () => {
    const response = await fetch(urls.redisRest, {
      method: "POST",
      headers: { authorization: "Bearer ticketarena", "content-type": "application/json" },
      body: JSON.stringify(["PING"]),
    });
    return response.ok;
  });
  return urls;
}

async function startNats(image, labels) {
  const nats = startContainer("nats", labels, [
    "--publish",
    "127.0.0.1::4222",
    "--publish",
    "127.0.0.1::8222",
    image("nats"),
    "--jetstream",
    "--http_port",
    "8222",
  ]);
  const health = `http://${nats(8222)}/healthz?js-enabled-only=true`;
  await waitFor("the NATS container", async () => (await fetch(health)).ok);
  return `nats://${nats(4222)}`;
}

/**
 * Starts the run's private Redis, its Upstash-compatible REST proxy and a JetStream server, on a
 * network of their own so the proxy reaches Redis by name. Returns the URLs the apps use.
 */
async function startServices() {
  const compose = readFileSync(join(root, "docker-compose.yml"), "utf8");
  const image = (repository) =>
    imageOf(compose, repository) ?? fail(`docker-compose.yml names no ${repository} image`);
  const labels = ["--label", `${OWNER_LABEL}=${owner}`];
  const created = docker("network", "create", ...labels, network);
  if (created.status !== 0) {
    fail(`cannot create a Docker network (is Docker running?): ${created.stderr.trim()}`);
  }
  undo.push(() => docker("network", "rm", network));

  const redis = process.env.E2E_REDIS_URL
    ? // The compose REST proxy and its token (docker-compose.yml); only metrics go through it.
      { redis: process.env.E2E_REDIS_URL, redisRest: "http://localhost:8079" }
    : await startRedis(image, labels);
  const nats = process.env.E2E_NATS_URL || (await startNats(image, labels));
  return { ...redis, nats };
}

/** The child process running now, so a signal can stop it before cleaning up. */
let current;

function stopCurrent() {
  if (current === undefined || current.exitCode !== null) {
    return;
  }
  if (process.platform === "win32") {
    // The child is a shell running pnpm running Playwright and the servers: end the whole tree.
    spawnSync("taskkill", ["/pid", String(current.pid), "/t", "/f"], { stdio: "ignore" });
  } else {
    current.kill("SIGTERM");
  }
}

/** Runs a command to completion without blocking, so signals are handled meanwhile. */
function exec(command, args, options) {
  return new Promise((done) => {
    current = spawn(command, args, { stdio: "inherit", ...options });
    current.once("error", (error) => {
      console.error(`verify:e2e: cannot start ${command}: ${error.message}`);
      done(1);
    });
    current.once("exit", (code) => done(code ?? 1));
  });
}

async function main() {
  if (!existsSync(join(root, "apps", "web", ".next", "BUILD_ID"))) {
    fail("no production build of the web app; run `pnpm verify:build` first");
  }
  say(`run ${id} (owner ${owner})`);
  await removeStaleResources();
  await createDatabase();
  const urls = await startServices();
  say(`Redis at ${urls.redis}, NATS at ${urls.nats}`);
  const webPort = await port(process.env.E2E_WEB_PORT);
  const workerPort = await port(process.env.E2E_WORKER_PORT);
  say(`web on port ${webPort}, worker health on port ${workerPort}`);

  const env = {
    ...process.env,
    DATABASE_URL: databaseUrl.href,
    DATABASE_DRIVER: "pg",
    REDIS_URL: urls.redis,
    UPSTASH_REDIS_REST_URL: urls.redisRest,
    UPSTASH_REDIS_REST_TOKEN: "ticketarena",
    NATS_URL: urls.nats,
    // Throwaway values for this run only.
    SESSION_SECRET: randomBytes(32).toString("hex"),
    ADMISSION_SECRET: randomBytes(32).toString("hex"),
    ADMIN_PASSWORD: randomBytes(12).toString("hex"),
    WORKER_HEALTH_URL: `http://localhost:${workerPort}/health`,
    NEXT_TELEMETRY_DISABLED: "1",
  };
  const step = async (title, command) => {
    say(title);
    // Fixed command strings through the shell (pnpm is a .cmd shim on Windows).
    if ((await exec(command, [], { cwd: root, env, shell: true })) !== 0) {
      fail(`"${title}" failed`);
    }
  };
  await step("applying the migrations", "pnpm --filter @ticketarena/db db:deploy");
  await step("seeding the catalog", "pnpm --filter @ticketarena/worker db:seed");

  rmSync(artifactsDir, { recursive: true, force: true });
  mkdirSync(artifactsDir, { recursive: true });
  say(`screenshots go to ${artifactsDir}`);

  return await exec("pnpm", ["exec", "playwright", "test", ...process.argv.slice(2)], {
    cwd: here,
    env: {
      ...env,
      E2E_WEB_PORT: webPort,
      E2E_WORKER_PORT: workerPort,
      E2E_DATABASE_URL: databaseUrl.href,
      E2E_ARTIFACTS_DIR: artifactsDir,
    },
    shell: process.platform === "win32",
  });
}

let signalled = false;
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
]) {
  process.on(signal, () => {
    if (signalled) {
      return;
    }
    signalled = true;
    say(`${signal}: stopping and cleaning up`);
    stopCurrent();
    cleanUp().finally(() => process.exit(code));
  });
}
// Last resort when the process exits with cleanup unfinished (e.g. a second signal).
process.on("exit", () => {
  if (undo.length > 0) {
    removeOwnDockerResources();
  }
});

let status = 1;
try {
  status = await main();
} catch (error) {
  console.error(`verify:e2e: ${error instanceof Failure ? error.message : error.stack}`);
}
if (!signalled) {
  await cleanUp();
  process.exit(status);
}
