// `pnpm verify:build`: a clean, secret-free production build of the web app.
//
// The web app validates its environment lazily, when a request first needs a value
// (apps/web/src/server/env.ts), so `next build` needs no database, Redis, NATS or secrets. This
// wrapper proves it on every run: it removes every application setting and credential from the
// environment, deletes the previous build output so no cache can hide a dependency, generates the
// Prisma client and builds. Validation itself stays on; nothing is skipped or stubbed.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Every setting the web app and the worker read (apps/web/src/server/env.ts, apps/worker/src/env.ts). */
const APP_SETTINGS = new Set([
  "DATABASE_URL",
  "DATABASE_DRIVER",
  "REDIS_URL",
  "REDIS_CONNECT_TIMEOUT_MS",
  "REDIS_COMMAND_TIMEOUT_MS",
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "NATS_URL",
  "NATS_TOKEN",
  "SESSION_SECRET",
  "ADMISSION_SECRET",
  "ADMIN_PASSWORD",
  "WORKER_HEALTH_URL",
  "ADMIT_RATE_PER_SECOND",
  "MAX_ACTIVE",
]);

/** Anything else that looks like a credential stays out of the build too. */
const CREDENTIAL = /(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIALS?)$/i;

/** The environment for the build: the caller's, minus application settings and credentials. */
export function secretFreeEnv(source) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (!(APP_SETTINGS.has(key) || CREDENTIAL.test(key) || key.startsWith("TEST_"))) {
      env[key] = value;
    }
  }
  env.NEXT_TELEMETRY_DISABLED = "1";
  return env;
}

/** The `.env*` files in `dir` that Next.js loads into the build (examples are never loaded). */
export function envFilesIn(dir) {
  return readdirSync(dir)
    .filter((name) => /^\.env(\..+)?$/.test(name) && !name.endsWith(".example"))
    .filter((name) => statSync(join(dir, name)).isFile())
    .sort();
}

function run(title, command, env, cwd) {
  process.stdout.write(`\nverify:build: ${title}\n`);
  // Fixed command strings through the shell (pnpm is a .cmd shim on Windows); nothing
  // user-supplied is spliced in.
  const result = spawnSync(command, { cwd, env, stdio: "inherit", shell: true });
  if (result.status !== 0) {
    console.error(`verify:build: "${title}" failed`);
    process.exit(result.status ?? 1);
  }
}

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const web = join(root, "apps", "web");
  const env = secretFreeEnv(process.env);
  const envFiles = envFilesIn(web);
  if (envFiles.length > 0) {
    // Next.js would read these into the build, so the result would no longer prove anything.
    console.error(
      `verify:build: apps/web has ${envFiles.join(", ")}; Next.js would load it into the build. ` +
        "Move it aside (the build needs none) and run again.",
    );
    process.exit(1);
  }
  rmSync(join(web, ".next"), { recursive: true, force: true });
  run("generating the Prisma client", "pnpm --filter @ticketarena/db db:generate", env, root);
  run(
    "building the web app (no app settings, no cache)",
    "pnpm --filter @ticketarena/web build",
    env,
    root,
  );
  if (!existsSync(join(web, ".next", "BUILD_ID"))) {
    console.error("verify:build: the build finished without .next/BUILD_ID");
    process.exit(1);
  }
  process.stdout.write("\nverify:build: ok, built without any application setting or secret\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
