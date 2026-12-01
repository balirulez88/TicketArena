import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  isProtected,
  loadRepository,
  requiredProtections,
  uncovered,
} from "./protected-coverage.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** A minimal repository: a root gate script calling a turbo task and a wrapper file. */
function fixture({ protectedList, extraRootScripts = {}, ci = [] }) {
  return {
    config: {
      gate: "pnpm infra:up && pnpm run verify:gate",
      checks: { e2e: { command: "pnpm run verify:e2e" } },
      protected: protectedList,
    },
    packages: [
      {
        dir: "",
        name: "root",
        scripts: {
          "infra:up": "docker compose up --detach --wait",
          "verify:gate": "pnpm run lint && pnpm run test",
          "verify:e2e": "pnpm --filter @x/e2e e2e",
          lint: "biome ci .",
          test: "turbo run test",
          ...extraRootScripts,
        },
      },
      { dir: "apps/e2e", name: "@x/e2e", scripts: { e2e: "node run.mjs" } },
      { dir: "apps/web", name: "@x/web", scripts: { test: "vitest run", build: "next build" } },
    ],
    ciCommands: ci,
    files: new Set(["apps/web/vitest.config.ts"]),
    wrapperCommands: [],
  };
}

const complete = [
  "biome.json",
  "turbo.json",
  "docker-compose.yml",
  "vitest.config.ts",
  "apps/e2e/run.mjs",
  "package.json#scripts.infra:up",
  "package.json#scripts.verify:gate",
  "package.json#scripts.verify:e2e",
  "package.json#scripts.lint",
  "package.json#scripts.test",
  "apps/e2e/package.json#scripts.e2e",
];

test("matches entries the way devflow does: names anywhere, globs, single JSON fields", () => {
  const entries = ["biome.json", "tooling/**", "package.json#scripts.test", "a/*.mjs"];
  assert.equal(isProtected({ path: "biome.json" }, entries), true);
  assert.equal(isProtected({ path: "apps/web/biome.json" }, entries), true);
  assert.equal(isProtected({ path: "tooling/x/y.mjs" }, entries), true);
  assert.equal(isProtected({ path: "a/b.mjs" }, entries), true);
  assert.equal(isProtected({ path: "a/b/c.mjs" }, entries), false);
  assert.equal(
    isProtected({ path: "apps/web/package.json", field: "scripts.test" }, entries),
    true,
  );
  assert.equal(isProtected({ path: "package.json", field: "scripts.lint" }, entries), false);
  // A field entry protects only that field, never the whole file.
  assert.equal(isProtected({ path: "package.json" }, entries), false);
  // .devflow/config.json is always protected; case and slashes do not matter.
  assert.equal(isProtected({ path: ".devflow/config.json" }, []), true);
  assert.equal(isProtected({ path: "Tooling\\Build.mjs" }, entries), true);
});

test("follows the gate, the checks and CI down to every script, file and config they run", () => {
  const required = requiredProtections(fixture({ protectedList: [] }))
    .map((r) => (r.field === undefined ? r.path : `${r.path}#${r.field}`))
    .sort();
  assert.deepEqual(required, [
    "apps/e2e/package.json#scripts.e2e",
    "apps/e2e/run.mjs",
    "apps/web/package.json#scripts.test",
    "apps/web/vitest.config.ts",
    "biome.json",
    "docker-compose.yml",
    "package.json#scripts.infra:up",
    "package.json#scripts.lint",
    "package.json#scripts.test",
    "package.json#scripts.verify:e2e",
    "package.json#scripts.verify:gate",
    "turbo.json",
  ]);
  assert.deepEqual(uncovered(fixture({ protectedList: complete })), []);
});

test("reports a new gate entrypoint that is not protected", () => {
  const repo = fixture({
    protectedList: complete,
    extraRootScripts: { "verify:gate": "pnpm run lint && pnpm run test && pnpm run audit" },
  });
  repo.packages[0].scripts.audit = "node tooling/audit.mjs";
  assert.deepEqual(
    uncovered(repo).map((r) => r.label),
    ["package.json#scripts.audit", "tooling/audit.mjs"],
  );
});

test("reports a script CI runs that the protected list misses", () => {
  const repo = fixture({ protectedList: complete, ci: ["pnpm run release-check"] });
  repo.packages[0].scripts["release-check"] = "node scripts/release.mjs";
  assert.deepEqual(
    uncovered(repo).map((r) => r.label),
    ["package.json#scripts.release-check", "scripts/release.mjs"],
  );
});

test("reports a workspace script a protected wrapper starts", () => {
  const repo = fixture({ protectedList: complete });
  repo.wrapperCommands = ["pnpm --filter @x/web build"];
  assert.deepEqual(
    uncovered(repo).map((r) => r.label),
    ["apps/web/package.json#scripts.build"],
  );
});

test("TicketArena's protected list covers everything its gate, checks and CI run", () => {
  const missing = uncovered(loadRepository(root)).map((r) => r.label);
  assert.deepEqual(missing, [], `add these to "protected" in .devflow/config.json`);
});
