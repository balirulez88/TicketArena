// Every worktree starts the same compose project, so `docker compose up` must see the same services
// from each of them. A path inside the checkout differs per worktree and replaces the container.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const read = (path) => readFileSync(join(import.meta.dirname, "..", path), "utf8");
const compose = parse(read("docker-compose.yml"));

test("no service mounts or builds from the checkout", () => {
  for (const [name, service] of Object.entries(compose.services)) {
    assert.equal(service.build, undefined, name);
    for (const volume of service.volumes ?? []) {
      assert.match(volume, /^[a-z][a-z-]*:/, `${name} mounts ${volume}`);
    }
  }
  for (const [name, config] of Object.entries(compose.configs ?? {})) {
    assert.equal(config.file, undefined, name);
  }
});

test("the inline NATS config has the settings of infra/nats/nats.conf", () => {
  const settings = (text) =>
    text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
  assert.deepEqual(settings(compose.configs.nats.content), settings(read("infra/nats/nats.conf")));
});
