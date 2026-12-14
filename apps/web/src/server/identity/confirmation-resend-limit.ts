import type { Logger } from "@ticketarena/contracts";
import type { RateLimitDecision } from "../rate-limiter";
import { createLazyWindowCounter, type WindowCounter } from "../upstash-metrics";

/**
 * Counts one confirmation-link resend of the user. Rejects when the store cannot be read or is not
 * configured: unlike the catalog limit, this one fails closed (spec: Rate limits), because without
 * it a signed-in user could make the Notification service send without bound.
 */
export type ResendLimit = (userId: string) => Promise<RateLimitDecision>;

/** The store behind the limit did not answer or is not configured; the resend is refused. */
export class ResendLimitUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super("The confirmation resend limit is unavailable; try again later", options);
    this.name = "ResendLimitUnavailableError";
  }
}

/** Production uses the defaults (spec: 1 per 60 s and 5 per 24 h per user); tests shorten them. */
export interface ResendLimitOptions {
  readonly prefix?: string;
  readonly intervalMs?: number;
  readonly dailyLimit?: number;
  readonly dayMs?: number;
  /** How long a resend waits for the store before it is refused. */
  readonly timeoutMs?: number;
}

interface ResendLimitConfig {
  readonly readEnv: () => Readonly<Record<string, string | undefined>>;
  readonly logger: Logger;
}

/**
 * Two fixed windows per user in the shared Upstash store, so every server instance counts the same
 * resends: one of `intervalMs` that admits a single resend, and one of `dayMs` that admits
 * `dailyLimit`. The day window is only counted for a resend the interval admitted, so retries
 * refused within a minute never use up the day's allowance.
 */
export function createResendLimit(
  { readEnv, logger }: ResendLimitConfig,
  {
    prefix = "",
    intervalMs = 60_000,
    dailyLimit = 5,
    dayMs = 24 * 60 * 60 * 1000,
    timeoutMs = 1000,
  }: ResendLimitOptions = {},
): ResendLimit {
  const resolveCounter = createLazyWindowCounter({ readEnv, logger, timeoutMs });
  return async (userId) => {
    let counter: WindowCounter;
    try {
      counter = resolveCounter();
    } catch (error) {
      // The configuration failure was logged once where it was read.
      throw new ResendLimitUnavailableError({ cause: error });
    }
    try {
      const interval = await counter.countInWindow(
        `${prefix}identity:resend:interval:${userId}`,
        intervalMs,
      );
      if (interval.count > 1) {
        return { allowed: false, retryAfterMs: interval.remainingMs };
      }
      const day = await counter.countInWindow(`${prefix}identity:resend:day:${userId}`, dayMs);
      return day.count <= dailyLimit
        ? { allowed: true }
        : { allowed: false, retryAfterMs: day.remainingMs };
    } catch (error) {
      logger.error(
        { userId, err: error instanceof Error ? error.message : String(error) },
        "confirmation resend refused: the rate limiter is unavailable",
      );
      throw new ResendLimitUnavailableError({ cause: error });
    }
  };
}
