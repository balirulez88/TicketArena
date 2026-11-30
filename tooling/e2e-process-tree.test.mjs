import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startOwned } from "../apps/e2e/process-tree.mjs";

const fixtures = join(import.meta.dirname, "fixtures");

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function until(what, check, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** Waits until the nested tree reports `<child pid> <grandchild pid> <port>`. */
async function treeOf(out) {
  await until(
    "the nested tree to start",
    () => existsSync(out) && readFileSync(out, "utf8") !== "",
  );
  const [child, grandchild, port] = readFileSync(out, "utf8").split(" ").map(Number);
  return { child, grandchild, port };
}

function portIsFree(port) {
  return new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(false));
    server.listen(port, () => server.close(() => done(true)));
  });
}

async function assertGone(tree) {
  await until("no survivors", () => !(isAlive(tree.child) || isAlive(tree.grandchild)), 10_000);
  assert.equal(await portIsFree(tree.port), true, `port ${tree.port} is still taken`);
}

test("stop() ends the whole tree it owns, grandchildren included, and frees their ports", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "tree-")), "pids");
  const owned = startOwned(process.execPath, [join(fixtures, "nested-tree.mjs"), out], {
    env: process.env,
  });
  const tree = await treeOf(out);
  assert.equal(isAlive(tree.grandchild), true);
  await owned.stop({ graceMs: 2_000 });
  // stop() returns only once the tree is gone, so the caller can drop what the tree used.
  assert.equal(isAlive(tree.child), false);
  assert.equal(isAlive(tree.grandchild), false);
  assert.equal(await portIsFree(tree.port), true);
  assert.notEqual(await owned.exited, 0);
});

test("registers the owned tree with devflow's enclosing supervisors while it runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "registry-"));
  const registry = join(dir, "procs");
  writeFileSync(registry, "");
  const owned = startOwned(process.execPath, ["-e", "setTimeout(() => {}, 300)"], {
    env: { ...process.env, DEVFLOW_PROC_REGISTRY: registry },
  });
  assert.equal(readFileSync(registry, "utf8"), `+${owned.pid}\n`);
  assert.equal(await owned.exited, 0);
  assert.equal(readFileSync(registry, "utf8"), `+${owned.pid}\n-${owned.pid}\n`);
});

test("a runner terminated the way its supervisor does it leaves no survivors", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "runner-")), "pids");
  const runner = spawn(process.execPath, [join(fixtures, "owned-runner.mjs"), out], {
    stdio: "ignore",
  });
  const exited = new Promise((done) => runner.once("exit", done));
  const tree = await treeOf(out);
  if (process.platform === "win32") {
    // Windows has no catchable SIGTERM: a supervisor ends the tree (devflow's killTree).
    spawnSync("taskkill", ["/pid", String(runner.pid), "/t", "/f"], { stdio: "ignore" });
  } else {
    // POSIX: the runner's own handler must stop its tree, which lives in a group of its own.
    runner.kill("SIGTERM");
  }
  await exited;
  await assertGone(tree);
});
