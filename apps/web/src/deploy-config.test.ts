import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
