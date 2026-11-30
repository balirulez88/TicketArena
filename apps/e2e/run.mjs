// `pnpm verify:e2e`: the browser end-to-end suite against the production build.
//
// Needs Docker, the compose services (`pnpm infra:up`) and a build (`pnpm verify:build`). Each run gets a
// database of its own, recreated from the migrations and the seed, a Redis database index of its
// own, a NATS JetStream server of its own (a throwaway container of the compose image, so a running
// `pnpm dev:local` worker never consumes its messages) and fresh throwaway secrets, so it never
// touches the `pnpm dev:local` data. E2E_NATS_URL points it at an existing server instead.
//
// Screenshots and their screenshots.json go to DEVFLOW_ARTIFACTS_DIR when devflow runs the
// check, otherwise to apps/e2e/artifacts/. Arguments are passed on to `playwright test`.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const say = (message) => process.stdout.write(`verify:e2e: ${message}\n`);
const fail = (message) => {
  console.error(`verify:e2e: ${message}`);
  process.exit(1);
};

const adminUrl = new URL(
  process.env.E2E_ADMIN_DATABASE_URL ??
    "postgresql://ticketarena:ticketarena@localhost:55432/postgres",
);
const database = "ticketarena_e2e";
const databaseUrl = new URL(adminUrl);
databaseUrl.pathname = `/${database}`;
const webPort = process.env.E2E_WEB_PORT ?? "3100";
const workerPort = process.env.E2E_WORKER_PORT ?? "8190";
const artifactsDir = resolve(process.env.DEVFLOW_ARTIFACTS_DIR ?? join(here, "artifacts"));

if (!existsSync(join(root, "apps", "web", ".next", "BUILD_ID"))) {
  fail("no production build of the web app; run `pnpm verify:build` first");
}

say(`recreating the ${database} database`);
const admin = new pg.Client({ connectionString: adminUrl.href });
try {
  await admin.connect();
  await admin.query(`drop database if exists ${database} with (force)`);
  await admin.query(`create database ${database}`);
} catch (error) {
  fail(`cannot reach Postgres (is \`pnpm infra:up\` running?): ${error.message}`);
} finally {
  await admin.end().catch(() => undefined);
}

/** Starts a private JetStream server; returns its URL and how to remove it. */
async function startNats() {
  const compose = readFileSync(join(root, "docker-compose.yml"), "utf8");
  const image = /image:\s*(nats:\S+)/.exec(compose)?.[1];
  if (image === undefined) {
    fail("docker-compose.yml names no nats image");
  }
  const name = `ticketarena-e2e-nats-${process.pid}`;
  const docker = (...args) => spawnSync("docker", args, { encoding: "utf8" });
  const started = docker(
    "run",
    "--detach",
    "--rm",
    "--name",
    name,
    "--publish",
    "127.0.0.1::4222",
    "--publish",
    "127.0.0.1::8222",
    image,
    "--jetstream",
    "--http_port",
    "8222",
  );
  if (started.status !== 0) {
    fail(`cannot start a NATS container (is Docker running?): ${started.stderr.trim()}`);
  }
  const stop = () => docker("rm", "--force", name);
  const port = (inner) => docker("port", name, `${inner}/tcp`).stdout.trim().split(/\r?\n/)[0];
  const health = `http://${port(8222)}/healthz?js-enabled-only=true`;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const ready = await fetch(health).then(
      (response) => response.ok,
      () => false,
    );
    if (ready) {
      return { url: `nats://${port(4222)}`, stop };
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  stop();
  fail("the NATS container did not become ready");
}

const nats = process.env.E2E_NATS_URL
  ? { url: process.env.E2E_NATS_URL, stop: () => undefined }
  : await startNats();
say(`NATS at ${nats.url}`);
process.on("exit", () => nats.stop());

const appEnv = {
  DATABASE_URL: databaseUrl.href,
  DATABASE_DRIVER: "pg",
  // Database index 1: the waiting room never shares keys with `pnpm dev:local` (index 0).
  REDIS_URL: process.env.E2E_REDIS_URL ?? "redis://localhost:6379/1",
  // The compose REST proxy and its token (docker-compose.yml); only metrics go through it.
  UPSTASH_REDIS_REST_URL: "http://localhost:8079",
  UPSTASH_REDIS_REST_TOKEN: "ticketarena",
  NATS_URL: nats.url,
  // Throwaway values for this run only.
  SESSION_SECRET: randomBytes(32).toString("hex"),
  ADMISSION_SECRET: randomBytes(32).toString("hex"),
  ADMIN_PASSWORD: randomBytes(12).toString("hex"),
  WORKER_HEALTH_URL: `http://localhost:${workerPort}/health`,
  NEXT_TELEMETRY_DISABLED: "1",
};
const env = { ...process.env, ...appEnv };

function step(title, command) {
  say(title);
  // Fixed command strings through the shell (pnpm is a .cmd shim on Windows).
  const result = spawnSync(command, { cwd: root, env, stdio: "inherit", shell: true });
  if (result.status !== 0) {
    fail(`"${title}" failed`);
  }
}

step("applying the migrations", "pnpm --filter @ticketarena/db db:deploy");
step("seeding the catalog", "pnpm --filter @ticketarena/worker db:seed");

rmSync(artifactsDir, { recursive: true, force: true });
mkdirSync(artifactsDir, { recursive: true });
say(`screenshots go to ${artifactsDir}`);

const result = spawnSync("pnpm", ["exec", "playwright", "test", ...process.argv.slice(2)], {
  cwd: here,
  env: {
    ...env,
    E2E_WEB_PORT: webPort,
    E2E_WORKER_PORT: workerPort,
    E2E_DATABASE_URL: databaseUrl.href,
    E2E_ARTIFACTS_DIR: artifactsDir,
  },
  stdio: "inherit",
  shell: process.platform === "win32",
});
process.exit(result.status ?? 1);
