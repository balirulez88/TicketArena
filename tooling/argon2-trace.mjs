// `node tooling/argon2-trace.mjs`, after `pnpm verify:build` on Linux (CI's Build and E2E job).
//
// Vercel runs the API route on linux-x64 with glibc, and `@node-rs/argon2` loads a prebuilt
// binary per platform at runtime, so every sign-in and registration needs that binary in the
// deployed function. What decides what is deployed is the build's file trace of the route
// (`route.js.nft.json`), not next.config or the lockfile: this reads the trace of a real
// production build and fails unless it lists the linux-x64-gnu binary and that file exists.
// Only a Linux install has the binary, so this runs on CI, not as part of the local gate.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ARGON2_LINUX_BINARY = "argon2.linux-x64-gnu.node";

const ROUTE_TRACE = join(".next", "server", "app", "api", "trpc", "[trpc]", "route.js.nft.json");

/** Checks the built API route's trace in `appDir`; never throws. */
export function checkArgon2Trace(appDir) {
  const tracePath = join(appDir, ROUTE_TRACE);
  if (!existsSync(tracePath)) {
    return { ok: false, message: `no ${tracePath}: build the web app first (pnpm verify:build)` };
  }
  const { files } = JSON.parse(readFileSync(tracePath, "utf8"));
  const traced = files.filter((file) => file.endsWith(`/${ARGON2_LINUX_BINARY}`));
  if (traced.length === 0) {
    return { ok: false, message: `${ARGON2_LINUX_BINARY} is not in the trace ${tracePath}` };
  }
  const binary = resolve(dirname(tracePath), traced[0]);
  if (!existsSync(binary)) {
    return { ok: false, message: `${binary} is traced but missing on disk` };
  }
  return { ok: true, message: `${binary} is in the API route's trace` };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = join(dirname(fileURLToPath(import.meta.url)), "..", "apps", "web");
  const { ok, message } = checkArgon2Trace(app);
  (ok ? process.stdout : process.stderr).write(`argon2 trace: ${message}\n`);
  process.exitCode = ok ? 0 : 1;
}
