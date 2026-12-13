// Naming, ownership and scope rules for what one `pnpm verify:e2e` run creates or removes, so
// concurrent runs (two worktrees, a devflow run beside a manual one) never share or remove each
// other's database, containers, network or files. Tested in tooling/e2e-isolation.test.mjs.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve } from "node:path";

/** Docker label and Postgres comment key carrying a resource's owner (`ownerTag`). */
export const OWNER_LABEL = "ticketarena.e2e.owner";

/** Prefix of every container and network a run creates. */
export const RESOURCE_PREFIX = "ticketarena-e2e-";

/** Prefix of every database a run creates. */
export const DATABASE_PREFIX = "ticketarena_e2e_";

const MAX_SLUG = 24;

/**
 * The run's id: its devflow run name (lowercase letters and digits only, so it is safe in a
 * database, container and network name) and a random suffix, so a rerun of the same devflow run
 * never meets its predecessor's leftovers.
 */
export function runId({ devflowRun, random }) {
  const slug = (devflowRun ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, MAX_SLUG);
  return `${slug === "" ? "local" : slug}-${random}`;
}

/** The run's own database; at most 16 + 24 + 1 + suffix characters, within Postgres's 63. */
export function databaseName(id) {
  return `${DATABASE_PREFIX}${id.replaceAll("-", "_")}`;
}

/**
 * Who owns a resource: host, platform and pid. The platform is part of it because Docker Desktop
 * is shared by Windows and WSL, which have the same host name but unrelated pids.
 */
export function ownerTag({ hostname, platform, pid }) {
  return `${hostname}/${platform}/${pid}`;
}

/**
 * Who a resource belongs to, judged from its owner tag: `stale` (an exited run on this host and
 * platform), `live`, `foreign` (another host or platform, e.g. WSL beside Windows on one Docker
 * Desktop, whose pids mean nothing here) or `unknown` (no readable tag, such as a container from
 * before labels existed). Only `stale` resources are ever removed: removing a live run's database
 * or containers is worse than leaving garbage, which the run reports instead.
 */
export function ownership(tag, self, isAlive) {
  const match = /^(.+)\/([^/]+)\/(\d+)$/.exec(tag);
  if (match === null) {
    return "unknown";
  }
  if (match[1] !== self.hostname || match[2] !== self.platform) {
    return "foreign";
  }
  return isAlive(Number(match[3])) ? "live" : "stale";
}

/** Whether a resource was left behind by an exited run on this host (see `ownership`). */
export function isStale(tag, self, isAlive) {
  return ownership(tag, self, isAlive) === "stale";
}

/**
 * An existing Redis to use instead of the run's own: all three settings or none. A Redis URL alone
 * would leave the metrics REST calls on the compose proxy, a different server (the shared one).
 */
export function redisOverride(env) {
  const names = ["E2E_REDIS_URL", "E2E_REDIS_REST_URL", "E2E_REDIS_REST_TOKEN"];
  const missing = names.filter((name) => !env[name]);
  if (missing.length === names.length) {
    return undefined;
  }
  if (missing.length > 0) {
    throw new Error(
      `an existing Redis needs ${names.join(", ")} together; missing ${missing.join(", ")}`,
    );
  }
  return {
    redis: env.E2E_REDIS_URL,
    redisRest: env.E2E_REDIS_REST_URL,
    redisRestToken: env.E2E_REDIS_REST_TOKEN,
  };
}

const inside = (parent, child) => {
  const path = relative(parent, child);
  return path === "" || !(path.startsWith("..") || isAbsolute(path));
};

/**
 * Refuses an artifacts folder whose cleanup could reach someone else's files: a filesystem root,
 * the project or a folder containing it, or the home folder or one containing it.
 */
export function checkArtifactsDir(dir, { root, home }) {
  const target = resolve(dir);
  const reason =
    target === parse(target).root
      ? "is a filesystem root"
      : inside(target, resolve(root))
        ? "is the project or contains it"
        : inside(target, resolve(home))
          ? "is the home folder or contains it"
          : undefined;
  if (reason !== undefined) {
    throw new Error(
      `DEVFLOW_ARTIFACTS_DIR ${target} ${reason}; give the check a folder of its own`,
    );
  }
}

/**
 * Removes what an earlier run wrote to `dir`: the screenshots its screenshots.json lists (only
 * images inside `dir`) and the index itself. Nothing else is touched, so a caller's folder
 * (devflow prepares one per check) keeps whatever else it holds.
 */
export function clearPreviousScreenshots(dir) {
  const index = join(dir, "screenshots.json");
  if (!existsSync(index)) {
    return;
  }
  for (const record of JSON.parse(readFileSync(index, "utf8"))) {
    const file = resolve(dir, String(record.file));
    if (file.endsWith(".png") && inside(resolve(dir), file) && file !== resolve(dir)) {
      rmSync(file, { force: true });
    }
  }
  rmSync(index, { force: true });
}

/** The image docker-compose.yml names for a repository, e.g. `nats` -> `nats:2.15.2-alpine`. */
export function imageOf(compose, repository) {
  const escaped = repository.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return new RegExp(`image:\\s*(${escaped}:\\S+)`).exec(compose)?.[1];
}

/**
 * The mock mailbox settings of one run (ticket 86): the web app serves the mailbox, and the tests
 * read it with the secret in the `x-mock-mailbox-key` header. The secret is made like the run's
 * other throwaway secrets, new on every run and never written to a file.
 */
export function mockMailboxSettings(random) {
  return {
    MOCK_MAILBOX_ENABLED: "true",
    MOCK_MAILBOX_SECRET: random(32).toString("hex"),
  };
}
