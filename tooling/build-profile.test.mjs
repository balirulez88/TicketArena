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

test("passes only the toolchain's own variables: cloud keys and unknown names stay out", () => {
  const env = secretFreeEnv({
    Path: "C:/Windows",
    PATHEXT: ".COM;.EXE",
    TEMP: "C:/Temp",
    TMP: "C:/Temp",
    USERPROFILE: "C:/Users/u",
    APPDATA: "C:/Users/u/AppData/Roaming",
    LOCALAPPDATA: "C:/Users/u/AppData/Local",
    ComSpec: "C:/Windows/system32/cmd.exe",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    CI: "true",
    npm_config_registry: "https://registry.npmjs.org/",
    AWS_ACCESS_KEY_ID: "AKIA",
    AWS_SECRET_ACCESS_KEY: "s",
    AZURE_CLIENT_SECRET_VALUE: "s",
    GOOGLE_APPLICATION_CREDENTIALS: "/k.json",
    database_url: "postgresql://u:p@db/x",
    npm_config__authToken: "t",
    "npm_config_//registry.npmjs.org/:_authToken": "t",
    NPM_TOKEN: "t",
    STRIPE_KEY: "sk_live",
    SOME_SERVICE_DSN: "https://k@sentry",
  });
  assert.deepEqual(Object.keys(env).sort(), [
    "APPDATA",
    "CI",
    "ComSpec",
    "LANG",
    "LC_ALL",
    "LOCALAPPDATA",
    "NEXT_TELEMETRY_DISABLED",
    "PATHEXT",
    "Path",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "npm_config_registry",
  ]);
});

test("names the web app's env files Next.js would still load", () => {
  const dir = mkdtempSync(join(tmpdir(), "build-profile-"));
  mkdirSync(join(dir, "sub"));
  for (const name of [".env", ".env.local", ".env.production", ".env.example", "env.txt"]) {
    writeFileSync(join(dir, name), "");
  }
  assert.deepEqual(envFilesIn(dir), [".env", ".env.local", ".env.production"]);
});
