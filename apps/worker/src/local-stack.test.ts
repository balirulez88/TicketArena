import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseMockMailboxEnv, parseServerEnv } from "../../web/src/server/env.js";
import { parseSeedEnv, parseWorkerEnv } from "./env.js";

// The one-command local stack (ticket 77, docs/operations/local-stack.md) is not started by any
// test, so these checks pin what it promises: the whole application from the existing images, in
// a safe start-up order, isolated from `pnpm infra:up`, and configured so both apps' own
// configuration boundaries accept it. A compose file that drifts from either env parser would
// otherwise only fail when someone runs `up`.

const repoRoot = join(import.meta.dirname, "../../..");

type Service = Record<string, unknown>;

// `merge` resolves the `<<:` keys; `logLevel: "error"` keeps Compose's own `!reset` / `!override`
// tags (which resolve to the plain collection here) from warning on every run.
const compose = parse(readFileSync(join(repoRoot, "infra/local/compose.yaml"), "utf8"), {
  merge: true,
  logLevel: "error",
}) as { name?: unknown; services?: Record<string, Service>; volumes?: Record<string, unknown> };

function service(name: string): Service {
  const found = compose.services?.[name];
  if (found === undefined) {
    throw new Error(`infra/local/compose.yaml has no "${name}" service`);
  }
  return found;
}

/** The service's environment as the container sees it: every value a string. */
function environment(name: string): Record<string, string> {
  const env = service(name)["environment"];
  if (typeof env !== "object" || env === null || Array.isArray(env)) {
    throw new Error(`"${name}" must list its environment as a map`);
  }
  return Object.fromEntries(Object.entries(env).map(([key, value]) => [key, String(value)]));
}

function hostOf(url: string | undefined): string {
  return new URL(url ?? "").hostname;
}

const buildDockerfile = (name: string): unknown =>
  (service(name)["build"] as { dockerfile?: unknown } | undefined)?.dockerfile;

describe("the local stack's services", () => {
  it.each(["postgres", "redis", "nats"])(
    "%s extends the root compose file without host ports",
    (name) => {
      expect(service(name)["extends"]).toEqual({ file: "../../docker-compose.yml", service: name });
      expect(service(name)["ports"]).toEqual([]);
    },
  );

  it("builds the worker image from the existing worker Dockerfile and the web image from the existing web Dockerfile", () => {
    expect(service("migrate")["build"]).toEqual({
      context: "../..",
      dockerfile: "infra/fly/worker/Dockerfile",
    });
    expect(service("web")["build"]).toEqual({
      context: "../..",
      dockerfile: "infra/load/web.Dockerfile",
    });
    const workerImage = service("migrate")["image"];
    expect(workerImage).toMatch(/^ticketarena-local\//);
    expect(service("seed")["image"]).toBe(workerImage);
    expect(service("worker")["image"]).toBe(workerImage);
    expect(service("web")["image"]).toMatch(/^ticketarena-local\//);
  });

  it("migrates with Prisma and seeds with the worker's idempotent seeder", () => {
    expect(service("migrate")["command"]).toEqual([
      "node_modules/.bin/prisma",
      "migrate",
      "deploy",
    ]);
    expect(service("migrate")["working_dir"]).toBe("/app/packages/db");
    expect(service("seed")["entrypoint"]).toEqual(["node_modules/.bin/tsx", "src/seed-main.ts"]);
    expect(buildDockerfile("seed")).toBeUndefined();
  });
});

describe("the local stack's start-up order", () => {
  it("migrates once Postgres is healthy, then seeds", () => {
    expect(service("migrate")["depends_on"]).toEqual({
      postgres: { condition: "service_healthy" },
    });
    expect(service("seed")["depends_on"]).toEqual({
      migrate: { condition: "service_completed_successfully" },
    });
  });

  it("starts the worker after migrate and seed, on a healthy Redis and NATS", () => {
    expect(service("worker")["depends_on"]).toEqual({
      migrate: { condition: "service_completed_successfully" },
      seed: { condition: "service_completed_successfully" },
      redis: { condition: "service_healthy" },
      nats: { condition: "service_healthy" },
    });
  });

  it("starts the web app after migrate and seed, on a healthy Redis", () => {
    expect(service("web")["depends_on"]).toMatchObject({
      migrate: { condition: "service_completed_successfully" },
      seed: { condition: "service_completed_successfully" },
      redis: { condition: "service_healthy" },
    });
  });

  it.each([
    ["worker", "http://127.0.0.1:8080/health"],
    ["web", "http://127.0.0.1:3000/api/trpc/health.check"],
  ])("gives %s a health check on %s", (name, url) => {
    const healthcheck = service(name)["healthcheck"] as { test?: unknown } | undefined;
    expect(JSON.stringify(healthcheck?.test)).toContain(url);
  });
});

describe("the local stack's isolation", () => {
  it("is its own Compose project with its own volumes", () => {
    expect(compose.name).toBe("ticketarena-local");
    expect(Object.keys(compose.volumes ?? {}).sort()).toEqual(["nats-data", "postgres-data"]);
  });

  it("publishes only the web app, on 127.0.0.1 and a configurable port", () => {
    const published = Object.entries(compose.services ?? {}).filter(
      ([, definition]) => Array.isArray(definition["ports"]) && definition["ports"].length > 0,
    );
    expect(published.map(([name]) => name)).toEqual(["web"]);
    expect(service("web")["ports"]).toEqual([`127.0.0.1:${"$"}{WEB_PORT:-3000}:3000`]);
  });
});

describe("the local stack's configuration", () => {
  it("passes the web app's own parseServerEnv with the in-stack service URLs", () => {
    const env = parseServerEnv(environment("web"));

    expect(env.DATABASE_DRIVER).toBe("pg");
    expect(hostOf(env.DATABASE_URL)).toBe("postgres");
    expect(hostOf(env.REDIS_URL)).toBe("redis");
    expect(hostOf(env.WORKER_HEALTH_URL)).toBe("worker");
  });

  it("enables the mock mailbox with the stack's own secret, unlike any other secret it holds", () => {
    const web = environment("web");
    const mailbox = parseMockMailboxEnv(web);

    expect(mailbox.enabled).toBe(true);
    const secret = mailbox.enabled ? mailbox.secret : "";
    expect(secret).toMatch(/^local-stack-/);
    expect([web["SESSION_SECRET"], web["ADMISSION_SECRET"], web["ADMIN_PASSWORD"]]).not.toContain(
      secret,
    );
  });

  it("serves the booking counters' REST endpoint inside the web container's network", () => {
    const url = new URL(parseServerEnv(environment("web")).UPSTASH_REDIS_REST_URL);
    const counters = service("web-counters");

    expect(counters["network_mode"]).toBe("service:web");
    expect(url.port === "" ? "80" : url.port).toBe("80");
    expect(environment("web-counters")["SRH_TOKEN"]).toBe(
      environment("web")["UPSTASH_REDIS_REST_TOKEN"],
    );
    expect(hostOf(environment("web-counters")["SRH_CONNECTION_STRING"])).toBe("redis");
  });

  it("passes the worker's parseWorkerEnv with the in-stack service URLs", () => {
    const env = parseWorkerEnv(environment("worker"));

    expect(hostOf(env.DATABASE_URL)).toBe("postgres");
    expect(hostOf(env.REDIS_URL)).toBe("redis");
    expect(hostOf(env.NATS_URL)).toBe("nats");
    expect(env.PORT).toBe(8080);
  });

  it("migrates and seeds the stack's own Postgres", () => {
    expect(hostOf(environment("migrate")["DATABASE_URL"])).toBe("postgres");
    expect(hostOf(parseSeedEnv(environment("seed")).DATABASE_URL)).toBe("postgres");
  });
});
