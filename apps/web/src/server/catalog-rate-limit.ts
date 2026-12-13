import type { Logger } from "@ticketarena/contracts";
import { z } from "zod";
import { parsePlatformEnv } from "./env";
import type { RateLimitDecision } from "./rate-limiter";
import { createLazyWindowCounter, type WindowCounter } from "./upstash-metrics";

/**
 * Counts one catalog query of the client that sent the request with these headers. Never rejects:
 * the limiter protects the catalog and must not be the reason it is down.
 */
export type CatalogLimit = (headers: Headers) => Promise<RateLimitDecision>;

/** The cause of a catalog refusal; the error formatter tells the client how long to wait. */
export class CatalogRateLimitedError extends Error {
  constructor(readonly retryAfterMs: number) {
    super(`Too many catalog queries; retry in ${retryAfterMs} ms`);
    this.name = "CatalogRateLimitedError";
  }
}

/** Production uses the defaults; tests inject their own key prefix and shorter limits. */
export interface CatalogLimitOptions {
  readonly prefix?: string;
  readonly limit?: number;
  readonly windowMs?: number;
  /** How long a query waits for the store before it passes uncounted. */
  readonly timeoutMs?: number;
}

interface CatalogLimitConfig {
  readonly readEnv: () => Readonly<Record<string, string | undefined>>;
  readonly logger: Logger;
}

const ALLOWED: RateLimitDecision = { allowed: true };

const clientAddressSchema = z.union([z.ipv4(), z.ipv6()]);

/**
 * The client address, only from the header Vercel's proxy sets itself and only on Vercel: anywhere
 * else the client could write that header, and so pick whose limit it uses up. Shared with the
 * sign-in and registration limits.
 */
export function trustedAddress(
  headers: Headers,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const address = clientAddressSchema.safeParse(headers.get("x-vercel-forwarded-for"));
  return address.success && parsePlatformEnv(env).onVercel ? address.data : undefined;
}

/** One limit per client address for all catalog queries, across every server instance. */
export function createCatalogLimit(
  { readEnv, logger }: CatalogLimitConfig,
  { prefix = "", limit = 600, windowMs = 60_000, timeoutMs = 1000 }: CatalogLimitOptions = {},
): CatalogLimit {
  const resolveCounter = createLazyWindowCounter({ readEnv, logger, timeoutMs });
  return async (headers) => {
    const address = trustedAddress(headers, readEnv());
    if (address === undefined) {
      return ALLOWED;
    }
    let counter: WindowCounter;
    try {
      counter = resolveCounter();
    } catch {
      // Already logged, once, where the configuration is read.
      return ALLOWED;
    }
    try {
      const key = `${prefix}catalog:rate:${address}`;
      const { count, remainingMs } = await counter.countInWindow(key, windowMs);
      return count <= limit ? ALLOWED : { allowed: false, retryAfterMs: remainingMs };
    } catch (error) {
      // The store's error text may repeat the command, and with it the key that names the client.
      const reason = (error instanceof Error ? error.message : String(error)).replaceAll(
        address,
        "<address>",
      );
      logger.warn({ err: reason }, "catalog rate limit skipped: the store did not answer");
      return ALLOWED;
    }
  };
}
