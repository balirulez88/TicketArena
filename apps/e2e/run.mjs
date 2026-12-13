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
// by the next one; a resource without a readable owner (from before owners were recorded) is
// only reported. SIGINT/SIGTERM/SIGHUP stop the whole process tree (process-tree.mjs), wait for
// it, then clean up. E2E_REDIS_URL with E2E_REDIS_REST_URL and E2E_REDIS_REST_TOKEN, or
// E2E_NATS_URL, point a run at existing servers instead, which it then neither cleans nor removes.
//
// One checkout runs one E2E at a time: the build, the screenshots and the Playwright report live
// in the checkout. Screenshots and their screenshots.json go to DEVFLOW_ARTIFACTS_DIR when devflow
// runs the check, otherwise to apps/e2e/artifacts/; a run removes only the screenshots the previous
// one recorded there. Arguments are passed on to `playwright test`.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  checkArtifactsDir,
  clearPreviousScreenshots,
  DATABASE_PREFIX,
  databaseName,
  imageOf,
  mockMailboxSettings,
  OWNER_LABEL,
  ownership,
  ownerTag,
  RESOURCE_PREFIX,
  redisOverride,
  runId,
} from "./isolation.mjs";
import { handleTermination, startOwned } from "./process-tree.mjs";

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

/** The single shared database runs used before each had its own; never dropped automatically. */
const LEGACY_DATABASE = "ticketarena_e2e";

// A console-wide Ctrl+Break must not kill the Docker client while the daemon is still creating
// its resource. Let the in-flight request finish, then handle the signal and clean up its result.
const docker = (...args) =>
  spawnSync("docker", args, {
    encoding: "utf8",
    windowsHide: true,
  });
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

/**
 * Set by the first termination signal. From then on no step starts (`checkpoint`), so whatever the
 * run creates is either already registered in `undo` or never created.
 */
let stopping = false;
function checkpoint() {
  if (stopping) {
    fail("stopped by a signal; nothing further is started");
  }
}

/**
 * Undo steps for what this run creates, newest last; run once, on success, failure or signal.
 * Each step is registered before its resource is created and is idempotent (`if exists`,
 * `--force`), so a resource whose creation was interrupted is still removed.
 */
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
  const judge = (tag) => ownership(tag, self, isAlive);
  const unknown = [];
  const format = `{{.Names}}	{{.Label "${OWNER_LABEL}"}}`;
  const containers = listed(
    docker("ps", "--all", "--filter", `name=${RESOURCE_PREFIX}`, "--format", format).stdout,
  );
  unknown.push(...containers.filter(({ tag }) => judge(tag) === "unknown").map(({ name }) => name));
  const staleContainers = containers
    .filter(({ tag }) => judge(tag) === "stale")
    .map(({ name }) => name);
  if (staleContainers.length > 0) {
    say(`removing containers of exited runs: ${staleContainers.join(", ")}`);
    docker("rm", "--force", "--volumes", ...staleContainers);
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
    .filter(({ tag }) => judge(tag) === "stale")
    .map(({ name }) => name);
  if (networks.length > 0) {
    say(`removing networks of exited runs: ${networks.join(", ")}`);
    docker("network", "rm", ...networks);
  }
  await withAdmin(async (admin) => {
    const { rows } = await admin.query(
      `select datname, shobj_description(oid, 'pg_database') as tag from pg_database
        where starts_with(datname, $1) or datname = $2`,
      [DATABASE_PREFIX, LEGACY_DATABASE],
    );
    for (const row of rows) {
      const tag = (row.tag ?? "").replace(`${OWNER_LABEL}=`, "");
      const verdict = judge(tag);
      if (verdict === "stale") {
        say(`dropping the database of an exited run: ${row.datname}`);
        await admin.query(`drop database if exists "${row.datname}" with (force)`);
      } else if (verdict === "unknown") {
        unknown.push(`database ${row.datname}`);
      }
    }
  });
  if (unknown.length > 0) {
    // Their owner cannot be judged, so they may belong to a live run: a human removes them.
    say(
      `left alone, owner unknown (remove by hand once no E2E run uses them): ${unknown.join(", ")}`,
    );
  }
}

async function createDatabase() {
  checkpoint();
  say(`creating the ${database} database`);
  undo.push(() =>
    withAdmin(async (cleanup) => {
      await cleanup.query(`drop database if exists "${database}" with (force)`);
      say(`dropped the ${database} database`);
    }),
  );
  await withAdmin(async (admin) => {
    await admin.query(`create database "${database}"`);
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

async function waitFor(what, probe, { seconds = 30, gone = () => false } = {}) {
  for (let attempt = 0; attempt < seconds * 2; attempt += 1) {
    checkpoint();
    if (await probe().catch(() => false)) {
      return;
    }
    if (gone()) {
      fail(`${what} exited before it became ready`);
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  fail(`${what} did not become ready`);
}

/** Starts one service container on the run's network; returns how to read its host ports. */
function startContainer(service, labels, args) {
  checkpoint();
  const name = `${network}-${service}`;
  // Registered first: an interrupted `docker run` may have created the container anyway.
  undo.push(() => docker("rm", "--force", "--volumes", name));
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
  const urls = {
    redis: `redis://${redis(6379)}`,
    redisRest: `http://${rest(80)}`,
    redisRestToken: "ticketarena",
  };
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
async function startServices(redisServer) {
  const compose = readFileSync(join(root, "docker-compose.yml"), "utf8");
  const image = (repository) =>
    imageOf(compose, repository) ?? fail(`docker-compose.yml names no ${repository} image`);
  const labels = ["--label", `${OWNER_LABEL}=${owner}`];
  checkpoint();
  undo.push(() => docker("network", "rm", network));
  const created = docker("network", "create", ...labels, network);
  if (created.status !== 0) {
    fail(`cannot create a Docker network (is Docker running?): ${created.stderr.trim()}`);
  }

  const redis = redisServer ?? (await startRedis(image, labels));
  const nats = process.env.E2E_NATS_URL || (await startNats(image, labels));
  return { ...redis, nats };
}

/** The process trees running now (a step, the servers, Playwright), so a signal can stop them. */
const running = new Set();

/** Starts a command as an owned process tree, without blocking, so signals are handled meanwhile. */
function own(command, args, options) {
  checkpoint();
  const tree = startOwned(command, args, options);
  running.add(tree);
  tree.exited.then(() => running.delete(tree));
  return tree;
}

const exec = (command, args, options) => own(command, args, options).exited;

/**
 * Starts the web app or the worker and waits until `url` answers as Playwright would (below 404).
 * The run owns the servers itself rather than Playwright's `webServer`: Playwright puts a server
 * in a process group of its own on POSIX, which neither this run's group nor a devflow supervisor
 * (DEVFLOW_PROC_REGISTRY) reaches, so a killed run would leave it running.
 */
async function startServer(name, command, url, env) {
  const tree = own(command, [], {
    cwd: root,
    env,
    shell: true,
    stdio: ["ignore", "ignore", "inherit"],
  });
  // Stopped before the database and containers it uses are removed (undo runs newest first).
  undo.push(() => tree.stop());
  let ended = false;
  tree.exited.then(() => {
    ended = true;
  });
  const answers = async () => {
    const response = await fetch(url);
    return response.status >= 200 && response.status < 404;
  };
  await waitFor(`the ${name}`, answers, { seconds: 120, gone: () => ended });
}

/** Settings that are wrong before anything is created: the Redis override, the artifacts folder. */
function checkSettings() {
  try {
    checkArtifactsDir(artifactsDir, { root, home: homedir() });
    return redisOverride(process.env);
  } catch (error) {
    return fail(error.message);
  }
}

async function main() {
  if (!existsSync(join(root, "apps", "web", ".next", "BUILD_ID"))) {
    fail("no production build of the web app; run `pnpm verify:build` first");
  }
  const redisServer = checkSettings();
  say(`run ${id} (owner ${owner})`);
  await removeStaleResources();
  await createDatabase();
  const urls = await startServices(redisServer);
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
    UPSTASH_REDIS_REST_TOKEN: urls.redisRestToken,
    NATS_URL: urls.nats,
    // Throwaway values for this run only.
    SESSION_SECRET: randomBytes(32).toString("hex"),
    ADMISSION_SECRET: randomBytes(32).toString("hex"),
    ADMIN_PASSWORD: randomBytes(12).toString("hex"),
    ...mockMailboxSettings(randomBytes),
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

  mkdirSync(artifactsDir, { recursive: true });
  clearPreviousScreenshots(artifactsDir);
  say(`screenshots go to ${artifactsDir}`);

  const testEnv = {
    ...env,
    E2E_WEB_PORT: webPort,
    E2E_WORKER_PORT: workerPort,
    E2E_DATABASE_URL: databaseUrl.href,
    E2E_ARTIFACTS_DIR: artifactsDir,
  };
  say("starting the web app and the worker");
  await startServer(
    "web app",
    "pnpm --filter @ticketarena/web start",
    `http://localhost:${webPort}/events`,
    { ...testEnv, PORT: webPort },
  );
  await startServer(
    "worker",
    "pnpm --filter @ticketarena/worker start",
    `http://localhost:${workerPort}/health`,
    { ...testEnv, PORT: workerPort },
  );
  return await exec("pnpm", ["exec", "playwright", "test", ...process.argv.slice(2)], {
    cwd: here,
    env: testEnv,
    shell: process.platform === "win32",
  });
}

let status = 1;
/** Settles when `main` has returned or failed; a signal waits for it before cleaning up. */
let settled = Promise.resolve();

const signalled = handleTermination(async (signal) => {
  say(`${signal}: stopping the running command and cleaning up`);
  stopping = true;
  // The servers must be gone before their database and containers are dropped.
  await Promise.all([...running].map((tree) => tree.stop()));
  // A provisioning step may be in flight (a database or container being created). `main` starts
  // nothing new now, so let it settle (bounded): what it created is then registered for cleanup.
  await Promise.race([settled, new Promise((done) => setTimeout(done, 60_000))]);
  await cleanUp();
});
// Last resort when the process exits with cleanup unfinished (e.g. a fatal error in a handler).
process.on("exit", () => {
  for (const tree of running) {
    tree.kill();
  }
  if (undo.length > 0) {
    removeOwnDockerResources();
  }
});

settled = main().then(
  (code) => {
    status = code;
  },
  (error) => {
    console.error(`verify:e2e: ${error instanceof Failure ? error.message : error.stack}`);
  },
);
await settled;
if (!signalled()) {
  await cleanUp();
  process.exit(status);
}
