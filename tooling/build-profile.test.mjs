import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { envFilesIn, secretFreeEnv } from "./build-profile.mjs";

test("drops every application setting and credential, keeps the toolchain's environment", () => {
  const env = secretFreeEnv({
    PATH: "/usr/bin",
    HOME: "/home/ci",
    SystemRoot: "C:\\Windows",
    DATABASE_URL: "postgresql://u:p@db/x",
    DATABASE_DRIVER: "pg",
    REDIS_URL: "redis://r",
    UPSTASH_REDIS_REST_URL: "https://x",
    UPSTASH_REDIS_REST_TOKEN: "t",
    NATS_URL: "nats://n",
    NATS_TOKEN: "t",
    SESSION_SECRET: "s",
    ADMISSION_SECRET: "s",
    ADMIN_PASSWORD: "p",
    WORKER_HEALTH_URL: "http://w/health",
    GITHUB_TOKEN: "t",
    ANTHROPIC_API_KEY: "k",
    NPM_CONFIG_REGISTRY: "https://registry.npmjs.org/",
  });
  assert.deepEqual(Object.keys(env).sort(), [
    "HOME",
    "NEXT_TELEMETRY_DISABLED",
    "NPM_CONFIG_REGISTRY",
    "PATH",
    "SystemRoot",
  ]);
  assert.equal(env.NEXT_TELEMETRY_DISABLED, "1");
});

test("names the web app's env files Next.js would still load", () => {
  const dir = mkdtempSync(join(tmpdir(), "build-profile-"));
  mkdirSync(join(dir, "sub"));
  for (const name of [".env", ".env.local", ".env.production", ".env.example", "env.txt"]) {
    writeFileSync(join(dir, name), "");
  }
  assert.deepEqual(envFilesIn(dir), [".env", ".env.local", ".env.production"]);
});
