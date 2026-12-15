import {
  type BookingMetrics,
  type BookingMetricsReader,
  type BookingMetricsReset,
  createRedisBookingMetrics,
  createRedisBookingMetricsReader,
  createRedisBookingMetricsReset,
  type RedisMetricsClient,
  type RedisMetricsDeleteClient,
  type RedisMetricsReadClient,
} from "@ticketarena/booking";
import type { Logger } from "@ticketarena/contracts";
import { parseMetricsEnv } from "./env";
import { createAdminRateLimiter, type RateLimitClient, type RateLimiter } from "./rate-limiter";

/** Counts calls in a fixed window that starts with the first call. */
export interface WindowCounter {
  /** Counts this call; resolves to the window's count so far and the time left of the window. */
  countInWindow(
    key: string,
    windowMs: number,
  ): Promise<{ readonly count: number; readonly remainingMs: number }>;
}

/** Runs a Lua script atomically: the account limits decide and record in one step each. */
export interface ScriptClient {
  /** Resolves to the script's integer reply. */
  evalInteger(
    script: string,
    keys: readonly string[],
    args: readonly (string | number)[],
  ): Promise<number>;
}

type UpstashClient = RedisMetricsClient &
  RedisMetricsReadClient &
  RedisMetricsDeleteClient &
  RateLimitClient &
  WindowCounter &
  ScriptClient;

// One script, so that a crash between counting and expiring can never leave a key that counts
// forever and refuses its client for good.
const COUNT_IN_WINDOW = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return { count, redis.call('PTTL', KEYS[1]) }
`;

const DEFAULT_TIMEOUT_MS = 2000;

interface UpstashClientConfig {
  readonly url: string;
  readonly token: string;
  readonly timeoutMs?: number;
}

/**
 * Upstash REST client for the commands metrics need. Errors name the command and the cause but
 * never include the token or the request headers.
 */
export function createUpstashMetricsClient(config: UpstashClientConfig): UpstashClient {
  async function command(args: readonly (string | number)[]): Promise<unknown> {
    const name = String(args[0]);
    let response: Response;
    try {
      response = await fetch(config.url, {
        method: "POST",
        headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.name : "unknown error";
      throw new Error(`Upstash ${name} failed: request did not complete (${reason})`);
    }
    const body: unknown = await response.json().catch(() => undefined);
    const upstashError = fieldOf(body, "error");
    if (!response.ok || upstashError !== undefined) {
      throw new Error(
        `Upstash ${name} failed: ${String(upstashError ?? `HTTP ${response.status}`)}`,
      );
    }
    return fieldOf(body, "result");
  }

  return {
    async hIncrBy(key, field, increment) {
      const result = await command(["HINCRBY", key, field, increment]);
      if (typeof result !== "number") {
        throw new Error("Upstash HINCRBY failed: response has no numeric result");
      }
      return result;
    },
    async hGetAll(key) {
      // The REST protocol returns a hash as a flat [field, value, field, value, ...] array.
      const result = await command(["HGETALL", key]);
      if (!Array.isArray(result)) {
        throw new Error("Upstash HGETALL failed: response has no array result");
      }
      const record: Record<string, string> = {};
      for (let i = 0; i + 1 < result.length; i += 2) {
        record[String(result[i])] = String(result[i + 1]);
      }
      return record;
    },
    async del(key) {
      return integerResult("DEL", await command(["DEL", key]));
    },
    async setNxPx(key, value, ttlMs) {
      // Upstash answers "OK" when the key was set and null when NX found it already there.
      return (await command(["SET", key, value, "NX", "PX", ttlMs])) === "OK";
    },
    async pTtl(key) {
      return integerResult("PTTL", await command(["PTTL", key]));
    },
    async countInWindow(key, windowMs) {
      const result = await command(["EVAL", COUNT_IN_WINDOW, 1, key, windowMs]);
      const [count, remainingMs]: unknown[] = Array.isArray(result) ? result : [];
      return {
        count: integerResult("EVAL", count),
        remainingMs: integerResult("EVAL", remainingMs),
      };
    },
    async evalInteger(script, keys, args) {
      return integerResult("EVAL", await command(["EVAL", script, keys.length, ...keys, ...args]));
    },
  };
}

function integerResult(name: string, result: unknown): number {
  if (typeof result !== "number") {
    throw new Error(`Upstash ${name} failed: response has no numeric result`);
  }
  return result;
}

function fieldOf(body: unknown, name: string): unknown {
  return typeof body === "object" && body !== null
    ? Object.entries(body).find(([key]) => key === name)?.[1]
    : undefined;
}

interface LazyMetricsConfig {
  readonly readEnv: () => Readonly<Record<string, string | undefined>>;
  readonly logger: Logger;
  readonly timeoutMs?: number;
}

/**
 * Builds a dependency on first call and caches the outcome, success or failure. A bad
 * configuration is logged once, at the boundary, and every later call rethrows the same error
 * without re-reading the environment.
 */
function lazyFromUpstash<T>(
  { readEnv, logger, timeoutMs }: LazyMetricsConfig,
  build: (client: UpstashClient) => T,
): () => T {
  let outcome: { value: T } | { failure: Error } | undefined;
  return () => {
    if (outcome === undefined) {
      try {
        const env = parseMetricsEnv(readEnv());
        outcome = {
          value: build(
            createUpstashMetricsClient({
              url: env.UPSTASH_REDIS_REST_URL,
              token: env.UPSTASH_REDIS_REST_TOKEN,
              ...(timeoutMs === undefined ? {} : { timeoutMs }),
            }),
          ),
        };
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        logger.error({ err: failure.message }, "metrics configuration is invalid");
        outcome = { failure };
      }
    }
    if ("failure" in outcome) {
      throw outcome.failure;
    }
    return outcome.value;
  };
}

/** The booking counters writer, built lazily so only procedures that record metrics need Upstash. */
export function createLazyMetrics(config: LazyMetricsConfig): () => BookingMetrics {
  return lazyFromUpstash(config, (client) => createRedisBookingMetrics(client));
}

/** The booking counters reader for the admin snapshot, built lazily like the writer. */
export function createLazyMetricsReader(config: LazyMetricsConfig): () => BookingMetricsReader {
  return lazyFromUpstash(config, (client) => createRedisBookingMetricsReader(client));
}

/** Zeroes an event's booking counters (the demo reset); built lazily like the writer. */
export function createLazyMetricsReset(config: LazyMetricsConfig): () => BookingMetricsReset {
  return lazyFromUpstash(config, (client) => createRedisBookingMetricsReset(client));
}

/**
 * The admin actions' rate limiter. It lives in the same Upstash store as the counters because
 * that store is shared by every serverless instance, which a global limit needs.
 */
export function createLazyAdminRateLimiter(config: LazyMetricsConfig): () => RateLimiter {
  return lazyFromUpstash(config, (client) => createAdminRateLimiter(client));
}

/** The counter behind the catalog limit, in the same shared store as the admin limiter. */
export function createLazyWindowCounter(config: LazyMetricsConfig): () => WindowCounter {
  return lazyFromUpstash(config, (client) => client);
}

/** The script runner behind the sign-in and registration limits, in the same shared store. */
export function createLazyScriptClient(config: LazyMetricsConfig): () => ScriptClient {
  return lazyFromUpstash(config, (client) => client);
}
