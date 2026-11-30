import assert from "node:assert/strict";
import { test } from "node:test";
import {
  databaseName,
  imageOf,
  isStale,
  legacyContainerOwner,
  ownerTag,
  runId,
} from "../apps/e2e/isolation.mjs";

const self = { hostname: "box", platform: "win32" };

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

test("reads the owner of a container started before runs were labelled", () => {
  assert.equal(legacyContainerOwner("ticketarena-e2e-nats-1234", self), "box/win32/1234");
  assert.equal(legacyContainerOwner("ticketarena-e2e-run1-ab-nats", self), undefined);
  assert.equal(legacyContainerOwner("ticketarena-nats-1", self), undefined);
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
