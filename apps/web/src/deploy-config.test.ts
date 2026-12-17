import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import nextConfig from "../next.config";
import { maxDuration } from "./app/api/seat-map/stream/route";
import { DEFAULT_SEAT_MAP_STREAM_TIMINGS } from "./server/seat-map-stream";

// vercel.json is read only by Vercel, so this pins what the deployment relies on (ADR 0013).
const vercel: unknown = JSON.parse(
  readFileSync(join(import.meta.dirname, "../vercel.json"), "utf8"),
);

describe("vercel.json", () => {
  it("turns off Vercel's git deployments, so only the deploy workflow deploys, after the migrations", () => {
    expect(vercel).toMatchObject({ git: { deploymentEnabled: false } });
  });

  it("generates the Prisma client before building the app", () => {
    expect(vercel).toMatchObject({
      buildCommand: expect.stringMatching(/db:generate[\s\S]*&&[\s\S]*build/),
    });
  });

  it("lets a lost client end the seat map stream's function, and only that one", () => {
    const route = "src/app/api/seat-map/stream/route.ts";

    expect(vercel).toHaveProperty("functions", { [route]: { supportsCancellation: true } });
    expect(existsSync(join(import.meta.dirname, "..", route))).toBe(true);
  });
});

describe("the seat map stream", () => {
  it("closes its connections before Vercel's time limit", () => {
    // 300 s is the most a function may run on Vercel's Hobby plan.
    expect(maxDuration).toBe(300);
    expect(DEFAULT_SEAT_MAP_STREAM_TIMINGS.lifetimeMs).toBe(240_000);
  });
});

// Vercel runs functions on linux-x64 with glibc, whatever machine builds. `@node-rs/argon2` loads a
// prebuilt binary per platform, so the API route's file tracing must carry the linux-x64-gnu one,
// or every sign-in and registration fails at runtime on Vercel (spec "Deployment check").
describe("the password hashing binary", () => {
  const ARGON2_ROUTE = "/api/trpc/[trpc]";
  const { version } = JSON.parse(
    readFileSync(join(import.meta.dirname, "../node_modules/@node-rs/argon2/package.json"), "utf8"),
  ) as { version: string };
  const binary = `../../node_modules/.pnpm/@node-rs+argon2-linux-x64-gnu@${version}/node_modules/@node-rs/argon2-linux-x64-gnu/argon2.linux-x64-gnu.node`;

  it("is loaded by Node at runtime, not bundled, so the traced binary is the one required", () => {
    expect(nextConfig.serverExternalPackages).toContain("@node-rs/argon2");
  });

  it("is in the production build's file tracing of the API route", () => {
    const includes = nextConfig.outputFileTracingIncludes?.[ARGON2_ROUTE] ?? [];

    expect(includes.filter((glob) => posix.matchesGlob(binary, glob))).not.toEqual([]);
    expect(existsSync(join(import.meta.dirname, "app/api/trpc/[trpc]/route.ts"))).toBe(true);
  });

  it("is installed on Linux: the lockfile pins it as the package's optional dependency", () => {
    const lockfile = readFileSync(join(import.meta.dirname, "../../../pnpm-lock.yaml"), "utf8");

    expect(lockfile).toContain(`'@node-rs/argon2-linux-x64-gnu@${version}':`);
    expect(lockfile).toContain(`'@node-rs/argon2-linux-x64-gnu': ${version}`);
  });
});

// The mock mailbox hands out working confirmation links, so no deployment may switch it on
// (ticket 87). `parseServerEnv` refuses it on any Vercel deployment; this pins that the deploy
// configuration in the repository does not even try.
describe("the mock mailbox in the deploy configuration", () => {
  const DEPLOY_FILES = [
    "apps/web/vercel.json",
    ".github/workflows/deploy.yml",
    "infra/fly/worker/fly.toml",
    "infra/fly/nats/fly.toml",
  ];

  it.each(DEPLOY_FILES)("%s sets no mock mailbox setting", (file) => {
    const source = readFileSync(join(import.meta.dirname, "../../..", file), "utf8");

    expect(source).not.toMatch(/MOCK_MAILBOX/);
  });

  it("vercel.json's build first runs the check that fails the build with the mailbox enabled", () => {
    const check = "src/deploy/mock-mailbox-build-check.ts";

    expect(vercel).toMatchObject({
      buildCommand: expect.stringMatching(/^node src\/deploy\/mock-mailbox-build-check\.ts && /),
    });
    expect(existsSync(join(import.meta.dirname, "..", check))).toBe(true);
  });

  it("vercel.json sets no environment for the build or the functions", () => {
    expect(vercel).not.toHaveProperty("env");
    expect(vercel).not.toHaveProperty("build.env");
  });
});
