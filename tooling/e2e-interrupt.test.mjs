// Exercise the diagnostic's failure lifecycle without Docker. The injected operations represent
// process, timer and Docker/DB boundaries; a real child and files prove disposal actually occurs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./e2e-interrupt.mjs";

test("a failed readiness wait stops the diagnostic's child and removes its foreign sentinels", async () => {
  const directory = mkdtempSync(join(tmpdir(), "interrupt-cleanup-"));
  const container = join(directory, "foreign-container");
  const database = join(directory, "foreign-database");
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    stdio: "ignore",
    detached: process.platform !== "win32",
  });
  const exited = new Promise((done) => child.once("exit", done));
  try {
    await assert.rejects(
      main({
        createSentinels: () => {
          writeFileSync(container, "owned by diagnostic");
          writeFileSync(database, "owned by diagnostic");
          return { container, database };
        },
        startRun: () => child.pid,
        wait: async () => {
          throw new Error("timed out waiting for the running phase");
        },
        disposeSentinels: (owned) => {
          rmSync(owned.container);
          rmSync(owned.database);
        },
      }),
      /timed out waiting/,
    );
    await Promise.race([
      exited,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("the diagnostic left its child running")), 1000),
      ),
    ]);
    assert.throws(() => process.kill(child.pid, 0));
    assert.equal(existsSync(container), false);
    assert.equal(existsSync(database), false);
  } finally {
    child.kill();
    await exited;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed child start still removes the sentinels already created", async () => {
  const directory = mkdtempSync(join(tmpdir(), "interrupt-start-"));
  const file = join(directory, "foreign-sentinel");
  try {
    await assert.rejects(
      main({
        createSentinels: () => {
          writeFileSync(file, "owned");
          return file;
        },
        startRun: () => {
          throw new Error("cannot start runner");
        },
        disposeSentinels: (owned) => rmSync(owned),
      }),
      /cannot start runner/,
    );
    assert.equal(existsSync(file), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
