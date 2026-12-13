import type { Logger } from "@ticketarena/contracts";
import { RedisUnavailableError } from "@ticketarena/waiting-room";
import superjson from "superjson";
import { z } from "zod";
import { parseCatalogCacheEnv, parseCatalogCacheExpiryEnv } from "./env";
import { createBoundedRedis } from "./redis-client";
import { eventDetailOutput, eventListOutput } from "./routers/catalog-schemas";

/** The unfiltered first page of `events.list`, the only page the cache holds. */
export type EventList = z.output<typeof eventListOutput>;
export type EventDetail = z.output<typeof eventDetailOutput>;

/**
 * The public catalog read through Redis (ADR 0030). Each method answers from the cache while the
 * stored answer is fresh, and otherwise calls `load` (Postgres) and stores its answer. `load`'s own
 * failure (an unknown event) is rethrown and nothing is stored; a cache failure never fails the
 * call. Only the catalog goes through here: seat, hold, order and waiting-room state never does.
 */
export interface CatalogCache {
  /**
   * `usable` decides whether a fresh stored page may still be served: one that lists an event that
   * has started since it was stored is not, and is replaced by the loaded page.
   */
  eventList(
    load: () => Promise<EventList>,
    usable?: (page: EventList) => boolean,
  ): Promise<EventList>;
  eventDetail(eventId: string, load: () => Promise<EventDetail>): Promise<EventDetail>;
}

export interface CatalogCacheConfig {
  readonly readEnv: () => Readonly<Record<string, string | undefined>>;
  readonly logger: Logger;
  /** Key prefix of the catalog keys; production uses none. */
  readonly prefix?: string;
  /** Epoch ms; injected so tests pass the expiry without waiting for it. */
  readonly now?: () => number;
}

interface Store {
  readonly get: (key: string) => Promise<string | null>;
  readonly set: (key: string, value: string, ttlMs: number) => Promise<unknown>;
  readonly ttlMs: number;
}

export function createCatalogCache({
  readEnv,
  logger,
  prefix = "",
  now = Date.now,
}: CatalogCacheConfig): CatalogCache {
  // Checked now, not on first use: an invalid expiry is a configuration error that stops the app
  // (as at server start), unlike a Redis outage, which the catalog survives on Postgres.
  const { CATALOG_CACHE_TTL_MS: ttlMs } = parseCatalogCacheExpiryEnv(readEnv());
  const resolveStore = lazyStore(readEnv, logger, ttlMs);

  const skip = (key: string, error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn(
      { key, err: reason },
      error instanceof RedisUnavailableError
        ? "catalog cache skipped: Redis is unavailable"
        : "catalog cache skipped: Redis refused the command",
    );
  };

  async function readThrough<S extends z.ZodType>(
    key: string,
    schema: S,
    load: () => Promise<z.output<S>>,
    usable: (value: z.output<S>) => boolean = () => true,
  ): Promise<z.output<S>> {
    const store = resolveStore();
    if (store === undefined) {
      return load();
    }
    let stored: string | null;
    try {
      stored = await store.get(key);
    } catch (error) {
      // No write is attempted after a failed read, so one failure logs one line.
      skip(key, error);
      return load();
    }
    const fresh = decode(stored, schema, now());
    if (fresh !== undefined && usable(fresh)) {
      return fresh;
    }
    const answer = await load();
    const valid = schema.safeParse(answer);
    if (!valid.success) {
      // The procedure's output validation reports it; a wrong answer is never stored.
      return answer;
    }
    try {
      await store.set(key, encode(valid.data, now() + store.ttlMs), store.ttlMs);
    } catch (error) {
      skip(key, error);
    }
    return valid.data;
  }

  // The version in the keys changes with the answers' meaning: an answer stored by an earlier
  // version (another web process mid-deploy included) is never read as today's, even where it
  // would pass today's schema. v2: events carry their start, category, city and time zone. v3:
  // the list is the first page of future events, `{ items, nextCursor }`.
  return {
    eventList: (load, usable) =>
      readThrough(`${prefix}catalog:v3:events`, eventListOutput, load, usable),
    eventDetail: (eventId, load) =>
      readThrough(`${prefix}catalog:v3:event:${eventId}`, eventDetailOutput, load),
  };
}

const envelope = z.object({ expiresAt: z.number(), value: z.unknown() });

/**
 * The expiry travels inside the entry and is checked against the injected clock, so freshness is
 * decided by the cache's clock, not Redis's; the key's own TTL only lets Redis drop old entries.
 * superjson keeps the dates dates across the round trip.
 */
function encode(value: unknown, expiresAt: number): string {
  return superjson.stringify({ expiresAt, value });
}

function decode<S extends z.ZodType>(
  stored: string | null,
  schema: S,
  nowMs: number,
): z.output<S> | undefined {
  if (stored === null) {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = superjson.parse(stored);
  } catch {
    return undefined;
  }
  const entry = envelope.safeParse(raw);
  if (!entry.success || entry.data.expiresAt <= nowMs) {
    return undefined;
  }
  // An entry of another shape (written before a schema change) is a miss, then overwritten.
  const value = schema.safeParse(entry.data.value);
  return value.success ? value.data : undefined;
}

/**
 * Validates the configuration and builds the bounded client on first use. Without `REDIS_URL` the
 * cache is off and nothing is logged: it is an optimisation, and an app without Redis (a build, a
 * test context) is not misconfigured for it. A Redis setting that is set but invalid is logged once
 * and turns the cache off for the process too (the expiry was already validated). Either way the catalog is read from Postgres, as before
 * the cache, and no request fails because of it.
 */
function lazyStore(
  readEnv: CatalogCacheConfig["readEnv"],
  logger: Logger,
  ttlMs: number,
): () => Store | undefined {
  let resolved: { readonly store: Store | undefined } | undefined;
  return () => {
    if (resolved === undefined) {
      resolved = { store: buildStore(readEnv, logger, ttlMs) };
    }
    return resolved.store;
  };
}

function buildStore(
  readEnv: CatalogCacheConfig["readEnv"],
  logger: Logger,
  ttlMs: number,
): Store | undefined {
  const source = readEnv();
  const { REDIS_URL } = source;
  if (REDIS_URL === undefined) {
    return undefined;
  }
  let env: ReturnType<typeof parseCatalogCacheEnv>;
  try {
    env = parseCatalogCacheEnv(source);
  } catch (error) {
    logger.error(
      { err: error instanceof Error ? error.message : String(error) },
      "catalog cache configuration is invalid; the catalog is read from Postgres",
    );
    return undefined;
  }
  const redis = createBoundedRedis({
    url: env.REDIS_URL,
    timeouts: {
      connectTimeoutMs: env.REDIS_CONNECT_TIMEOUT_MS,
      commandTimeoutMs: env.REDIS_COMMAND_TIMEOUT_MS,
    },
    logger,
  });
  return {
    get: (key) => redis.run((client) => client.get(key)),
    set: (key, value, ttlMs) =>
      redis.run((client) => client.set(key, value, { expiration: { type: "PX", value: ttlMs } })),
    ttlMs,
  };
}
