// `pnpm verify:build`: a clean, secret-free production build of the web app.
//
// The web app validates its environment lazily, when a request first needs a value
// (apps/web/src/server/env.ts), so `next build` needs no database, Redis, NATS or secrets. This
// wrapper proves it on every run: the build sees only the toolchain's own variables (an
// allowlist, so no application setting or credential under any name), the previous build output
// is deleted so no cache can hide a dependency, then it generates the Prisma client and builds.
// Validation itself stays on; nothing is skipped or stubbed.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The only variables the build sees: what Node, pnpm, Prisma and Next.js need to find their tools,
 * caches and temporary folders on Linux, macOS and Windows. An allowlist, not a denylist: a
 * credential under a name nobody thought of (a cloud key, a lowercase `database_url` on a
 * case-insensitive Windows environment) never reaches the build. Names compare case-insensitively.
 */
const TOOLCHAIN = new Set(
  [
    "PATH",
    "PATHEXT",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LANGUAGE",
    "TZ",
    "TERM",
    "CI",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "COMSPEC",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "COMMONPROGRAMFILES",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "OS",
    "PNPM_HOME",
  ].map((name) => name.toUpperCase()),
);

/** Locale and pnpm/npm settings (registry, store) are passed by prefix, credentials never. */
const TOOLCHAIN_PREFIXES = ["LC_", "NPM_CONFIG_"];

/** A credential-looking name stays out even when its prefix is allowed (`npm_config__authToken`). */
const CREDENTIAL = /(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIALS?|_AUTH|AUTH$)/i;

function isToolchain(name) {
  const upper = name.toUpperCase();
  if (CREDENTIAL.test(name)) {
    return false;
  }
  return TOOLCHAIN.has(upper) || TOOLCHAIN_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/** The environment for the build: only the toolchain's variables from the caller's. */
export function secretFreeEnv(source) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (isToolchain(key)) {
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
