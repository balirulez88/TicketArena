import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ARGON2_LINUX_BINARY, checkArgon2Trace } from "./argon2-trace.mjs";

/** A fake app with a built API route whose trace lists `traced` (relative to the trace file). */
function builtApp(traced, { present = traced } = {}) {
  const app = mkdtempSync(join(tmpdir(), "argon2-trace-"));
  const routeDir = join(app, ".next", "server", "app", "api", "trpc", "[trpc]");
  mkdirSync(routeDir, { recursive: true });
  writeFileSync(join(routeDir, "route.js.nft.json"), JSON.stringify({ version: 1, files: traced }));
  for (const file of present) {
    const path = join(routeDir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }
  return app;
}

const linuxBinary = `../../../../../../node_modules/@node-rs/argon2-linux-x64-gnu/${ARGON2_LINUX_BINARY}`;

test("passes when the route's trace lists the linux-x64-gnu binary and the file is there", () => {
  const result = checkArgon2Trace(builtApp(["../../../../chunks/a.js", linuxBinary]));
  assert.equal(result.ok, true);
  assert.match(result.message, /argon2\.linux-x64-gnu\.node/);
});

test("fails when the trace lists no linux-x64-gnu binary", () => {
  const winBinary = linuxBinary.replaceAll("linux-x64-gnu", "win32-x64-msvc");
  const result = checkArgon2Trace(builtApp([winBinary]));
  assert.equal(result.ok, false);
  assert.match(result.message, /not in the trace/);
});

test("fails when the traced binary is missing on disk", () => {
  const result = checkArgon2Trace(builtApp([linuxBinary], { present: [] }));
  assert.equal(result.ok, false);
  assert.match(result.message, /missing/);
});

test("fails naming the trace file when the app was not built", () => {
  const result = checkArgon2Trace(mkdtempSync(join(tmpdir(), "argon2-trace-")));
  assert.equal(result.ok, false);
  assert.match(result.message, /route\.js\.nft\.json/);
});
