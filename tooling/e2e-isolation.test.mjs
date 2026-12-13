import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { test } from "node:test";
import {
  checkArtifactsDir,
  clearPreviousScreenshots,
  databaseName,
  imageOf,
  isStale,
  mockMailboxSettings,
  ownership,
  ownerTag,
  redisOverride,
  runId,
} from "../apps/e2e/isolation.mjs";

const self = { hostname: "box", platform: "win32" };

test("enables the mock mailbox with a throwaway secret of 32 random bytes in hex", () => {
  const settings = mockMailboxSettings(randomBytes);
  assert.equal(settings.MOCK_MAILBOX_ENABLED, "true");
  assert.equal(typeof settings.MOCK_MAILBOX_SECRET, "string");
  assert.match(settings.MOCK_MAILBOX_SECRET, /^[0-9a-f]{64}$/);
});

test("gives every run a different mock mailbox secret", () => {
  assert.notEqual(
    mockMailboxSettings(randomBytes).MOCK_MAILBOX_SECRET,
    mockMailboxSettings(randomBytes).MOCK_MAILBOX_SECRET,
  );
});

test("renders the mock mailbox secret from the bytes it is given", () => {
  const settings = mockMailboxSettings((size) => Buffer.alloc(size, 0xab));
  assert.equal(settings.MOCK_MAILBOX_SECRET, "ab".repeat(32));
});

test("names a run after its devflow run, plus a random suffix so reruns never collide", () => {
  assert.equal(
    runId({ devflowRun: "run-202611211043", random: "a1b2c3d4" }),
    "run202611211043-a1b2c3d4",
  );
  assert.equal(runId({ devflowRun: undefined, random: "a1b2c3d4" }), "local-a1b2c3d4");
  assert.equal(runId({ devflowRun: "  ", random: "a1b2c3d4" }), "local-a1b2c3d4");
  assert.equal(runId({ devflowRun: "Run_X/../Y", random: "00ff" }), "runxy-00ff");
});

test("keeps the run id short enough for a Postgres database name", () => {
  const id = runId({ devflowRun: "r".repeat(200), random: "a1b2c3d4" });
  assert.equal(id, `${"r".repeat(24)}-a1b2c3d4`);
  const name = databaseName(id);
  assert.equal(name, `ticketarena_e2e_${"r".repeat(24)}_a1b2c3d4`);
  assert.ok(name.length <= 63);
});

test("treats a resource as stale only when its owner ran on this host and has exited", () => {
  const tag = ownerTag({ ...self, pid: 42 });
  assert.equal(tag, "box/win32/42");
  assert.equal(
    isStale(tag, self, () => false),
    true,
  );
  assert.equal(
    isStale(tag, self, () => true),
    false,
  );
  // Another host or OS (e.g. WSL sharing Docker Desktop): its pids mean nothing here.
  assert.equal(
    isStale("box/linux/42", self, () => false),
    false,
  );
  assert.equal(
    isStale("other/win32/42", self, () => false),
    false,
  );
  for (const unknown of ["", "garbage", "box/win32/", "box/win32/x"]) {
    assert.equal(
      isStale(unknown, self, () => false),
      false,
    );
  }
});

test("leaves a resource without a readable owner alone, whatever platform made it", () => {
  // An unlabelled `ticketarena-e2e-nats-<pid>` from before labels existed carries only a pid:
  // made under WSL it would look dead to Windows (and the other way round), so it is never judged.
  assert.equal(
    ownership("", self, () => false),
    "unknown",
  );
  assert.equal(
    ownership("garbage", self, () => false),
    "unknown",
  );
  assert.equal(
    ownership("box/linux/42", self, () => false),
    "foreign",
  );
  assert.equal(
    ownership("box/win32/42", self, () => true),
    "live",
  );
  assert.equal(
    ownership("box/win32/42", self, () => false),
    "stale",
  );
});

test("finds a service's image in docker-compose.yml", () => {
  const compose = [
    "services:",
    "  redis:",
    "    image: redis:7.4.12-alpine",
    "  redis-http:",
    "    image: hiett/serverless-redis-http:0.0.10",
    "  nats:",
    "    image: nats:2.15.2-alpine",
  ].join("\n");
  assert.equal(imageOf(compose, "nats"), "nats:2.15.2-alpine");
  assert.equal(imageOf(compose, "redis"), "redis:7.4.12-alpine");
  assert.equal(
    imageOf(compose, "hiett/serverless-redis-http"),
    "hiett/serverless-redis-http:0.0.10",
  );
  assert.equal(imageOf(compose, "postgres"), undefined);
});

test("uses an existing Redis only with its own REST proxy and token, never the compose one", () => {
  assert.equal(redisOverride({}), undefined);
  assert.deepEqual(
    redisOverride({
      E2E_REDIS_URL: "redis://r:6379",
      E2E_REDIS_REST_URL: "http://r:8080",
      E2E_REDIS_REST_TOKEN: "t",
    }),
    { redis: "redis://r:6379", redisRest: "http://r:8080", redisRestToken: "t" },
  );
  assert.throws(
    () => redisOverride({ E2E_REDIS_URL: "redis://r:6379" }),
    /E2E_REDIS_REST_URL, E2E_REDIS_REST_TOKEN/,
  );
  assert.throws(
    () => redisOverride({ E2E_REDIS_REST_TOKEN: "t" }),
    /E2E_REDIS_URL, E2E_REDIS_REST_URL/,
  );
});

test("refuses an artifacts folder that is a filesystem root, the project, an ancestor or home", () => {
  const base = mkdtempSync(join(tmpdir(), "e2e-artifacts-"));
  const root = join(base, "project");
  const home = join(base, "home");
  const where = { root, home };
  assert.doesNotThrow(() => checkArtifactsDir(join(root, ".devflow", "runs", "r1", "e2e"), where));
  assert.doesNotThrow(() => checkArtifactsDir(join(base, "elsewhere", "e2e"), where));
  for (const bad of [parse(base).root, root, base, home, join(root, "..")]) {
    assert.throws(() => checkArtifactsDir(bad, where), /DEVFLOW_ARTIFACTS_DIR/, bad);
  }
});

test("removes only the screenshots an earlier run recorded, never anything else", () => {
  const base = mkdtempSync(join(tmpdir(), "e2e-artifacts-"));
  const dir = join(base, "check");
  mkdirSync(join(dir, "sub"), { recursive: true });
  const write = (path) => writeFileSync(path, "x");
  write(join(dir, "01-events.png"));
  write(join(dir, "sub", "02.png"));
  write(join(dir, "sentinel.txt"));
  write(join(dir, "unlisted.png"));
  write(join(base, "outside.png"));
  writeFileSync(
    join(dir, "screenshots.json"),
    JSON.stringify([
      { file: "01-events.png" },
      { file: "sub/02.png" },
      { file: "../outside.png" },
      { file: "sentinel.txt" },
    ]),
  );
  clearPreviousScreenshots(dir);
  assert.equal(existsSync(join(dir, "01-events.png")), false);
  assert.equal(existsSync(join(dir, "sub", "02.png")), false);
  assert.equal(existsSync(join(dir, "screenshots.json")), false);
  assert.equal(existsSync(join(dir, "sentinel.txt")), true);
  assert.equal(existsSync(join(dir, "unlisted.png")), true);
  assert.equal(existsSync(join(base, "outside.png")), true);
  // A folder that does not exist yet, or holds no index, is fine.
  assert.doesNotThrow(() => clearPreviousScreenshots(join(base, "missing")));
});
