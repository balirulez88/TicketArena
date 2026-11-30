// Pure naming and ownership rules for the resources one `pnpm verify:e2e` run creates, so
// concurrent runs (two worktrees, a devflow run beside a manual one) never share or remove each
// other's database, containers or network. Tested in tooling/e2e-isolation.test.mjs.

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
 * Whether a resource was left behind by a run that no longer exists. Only an owner on this host
 * and platform can be judged; anything else (another machine, WSL, an unreadable tag) is kept,
 * because removing a live run's database or containers is worse than leaving garbage.
 */
export function isStale(tag, self, isAlive) {
  const match = /^(.+)\/([^/]+)\/(\d+)$/.exec(tag);
  if (match === null || match[1] !== self.hostname || match[2] !== self.platform) {
    return false;
  }
  return !isAlive(Number(match[3]));
}

/** The owner of an unlabelled `ticketarena-e2e-nats-<pid>` container from before labels existed. */
export function legacyContainerOwner(name, self) {
  const match = /^ticketarena-e2e-nats-(\d+)$/.exec(name);
  return match === null ? undefined : ownerTag({ ...self, pid: Number(match[1]) });
}

/** The image docker-compose.yml names for a repository, e.g. `nats` -> `nats:2.15.2-alpine`. */
export function imageOf(compose, repository) {
  const escaped = repository.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return new RegExp(`image:\\s*(${escaped}:\\S+)`).exec(compose)?.[1];
}
