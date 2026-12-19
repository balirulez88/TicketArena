import { createHash, randomUUID } from "node:crypto";
import type { Logger } from "@ticketarena/contracts";
import { normalizeEmail } from "@ticketarena/identity";
import { trustedAddress } from "../catalog-rate-limit";
import { createLazyScriptClient } from "../upstash-metrics";

const MINUTE_MS = 60_000;

/** Sign-in: an address may fail this often per window before every attempt from it is refused. */
export const SIGN_IN_FAILURES_PER_ADDRESS = 20;
export const SIGN_IN_ADDRESS_WINDOW_MS = 15 * MINUTE_MS;
/** Sign-in: after this many failures for one email, one attempt per spacing from any address... */
export const SIGN_IN_FAILURES_PER_EMAIL = 5;
export const SIGN_IN_EMAIL_SPACING_MS = MINUTE_MS;
/** ...until this long passes without a failure. There is no hard lockout. */
export const SIGN_IN_EMAIL_QUIET_MS = 15 * MINUTE_MS;
export const REGISTRATIONS_PER_ADDRESS = 5;
export const REGISTRATION_WINDOW_MS = 60 * MINUTE_MS;
/** Password reset requests: this many per email and per address within any sliding window. */
export const RESET_REQUESTS_PER_EMAIL = 3;
export const RESET_REQUESTS_PER_ADDRESS = 10;
export const RESET_REQUEST_WINDOW_MS = 60 * MINUTE_MS;
/**
 * Reset link redemptions: this many per address within any sliding window. Each one that finds a
 * usable link costs an argon2 hash, and the procedure needs no sign-in.
 */
export const PASSWORD_RESETS_PER_ADDRESS = 10;
export const PASSWORD_RESET_WINDOW_MS = 15 * MINUTE_MS;

/**
 * A request refused by its rate limit (sign-in, registration, password reset request or
 * redemption, password change, confirmation resend); `retryAfterMs` is when it may be let through.
 */
export class RateLimitedError extends Error {
  readonly code = "RATE_LIMITED";

  constructor(readonly retryAfterMs: number) {
    super(`RATE_LIMITED: too many requests; retry in ${retryAfterMs} ms`);
    this.name = "RateLimitedError";
  }
}

/**
 * The limits could not answer: their store is unreachable or not configured. The request is refused
 * (fail closed) without a domain code, as an outage is nothing the client can act on.
 */
export class AccountLimitsUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super("Account requests are unavailable right now; try again later", options);
    this.name = "AccountLimitsUnavailableError";
  }
}

/** One sign-in attempt that passed the limits and holds a reserved slot until it is settled. */
export interface SignInAttempt {
  /**
   * When the reservation lapses. From then on the limits no longer count this attempt, so its
   * verdict must not reach the client: an attempt settled this late is refused without one.
   */
  readonly expiresAt: Date;
  /** The password check failed with wrong credentials: the slot becomes a counted failure. */
  failed(at: Date): Promise<void>;
  /**
   * The password was right. The address gets its reservation back, but a throttled email's spacing
   * slot stays used: after five failures it is one attempt per minute, whatever its outcome.
   */
  succeeded(): Promise<void>;
  /** The attempt ended before a password verdict (an error): everything it held is given back. */
  release(): Promise<void>;
}

/**
 * The account limits of one request's client address. Each step throws
 * `RateLimitedError` when the limit refuses, and rejects with any other error when the store cannot
 * be reached or is not configured: the caller must then refuse the request (fail closed).
 */
export interface AccountLimits {
  /**
   * Before the password is checked; refuses while the address or the email is throttled, and
   * otherwise reserves the attempt, which the caller then settles exactly once.
   */
  beforeSignIn(email: string, at: Date): Promise<SignInAttempt>;
  /** Before an account is created; counts the registration for the address. */
  beforeRegistration(at: Date): Promise<void>;
  /**
   * Before a password reset request is recorded; counts the request for the email and the address,
   * whether or not the email has an account, so the limit itself tells nothing about that. A
   * sliding window on the store's own clock, so every web instance counts in one window.
   */
  beforeResetRequest(email: string): Promise<void>;
  /**
   * Before a reset link is redeemed (before the token is even looked up); counts the address. A
   * sliding window on the store's own clock, as `beforeResetRequest`.
   */
  beforePasswordReset(): Promise<void>;
}

/** Binds the limits to the client address of a request with these headers. */
export type AccountLimitsFor = (headers: Headers) => AccountLimits;

/**
 * How long a reserved sign-in attempt holds its slot when it is never settled (the request died
 * between the check and the password result). A sign-in settles within a few seconds (one argon2
 * verification and a session insert, Upstash calls time out after 2 s), so a crashed request holds
 * a slot for at most this long, and then the attempt counts as neither failure nor reservation.
 */
export const SIGN_IN_RESERVATION_MS = 30_000;

// The sign-in and registration scripts take time from the app's clock (ARGV[1], ms), not from Redis,
// so their decisions follow the injected clock; key expiry only collects keys whose windows have
// ended. The sliding logs below read Redis's clock instead. Each script reads and
// writes in one atomic step. The password check runs between two scripts, so the check alone could
// let N concurrent attempts all pass before any of them is counted; instead BEFORE_SIGN_IN reserves
// the attempt in the same step that checks the limit, and counts failures plus unsettled
// reservations against it. N concurrent attempts on any instances therefore reach the password
// check at most as often as the limit allows. A reply of 0 means allowed, anything else is the wait
// in ms.

// KEYS: address failures {start, count}, address reservations (sorted set, score = reserved at),
// email failures {count, last, slot, prevSlot, slotHolder}, email reservations (sorted set).
// ARGV: now, address limit, address window, email threshold, email quiet period, email spacing,
// reservation bound, reservation id.
const BEFORE_SIGN_IN = `
local now = tonumber(ARGV[1])
local bound = tonumber(ARGV[7])
local function pending(key)
  redis.call('ZREMRANGEBYSCORE', key, '-inf', now - bound)
  return redis.call('ZCARD', key)
end
local function oldestEnds(key)
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  return math.max(tonumber(oldest[2]) + bound - now, 1)
end
local address = redis.call('HMGET', KEYS[1], 'start', 'count')
local start = tonumber(address[1])
local failures = 0
if start ~= nil and now - start < tonumber(ARGV[3]) then
  failures = tonumber(address[2])
end
if failures >= tonumber(ARGV[2]) then
  return start + tonumber(ARGV[3]) - now
end
if failures + pending(KEYS[2]) >= tonumber(ARGV[2]) then
  return oldestEnds(KEYS[2])
end
local email = redis.call('HMGET', KEYS[3], 'count', 'last', 'slot')
local last = tonumber(email[2])
local emailFailures = 0
if last ~= nil and now - last < tonumber(ARGV[5]) then
  emailFailures = tonumber(email[1])
end
local emailPending = pending(KEYS[4])
local threshold = tonumber(ARGV[4])
if emailFailures + emailPending >= threshold then
  -- Throttled: only the spacing's one slot is let through, and only once a failure set it.
  local slot = nil
  if emailFailures > 0 then
    slot = tonumber(email[3])
  end
  if slot == nil then
    return oldestEnds(KEYS[4])
  end
  if now < slot + tonumber(ARGV[6]) then
    return slot + tonumber(ARGV[6]) - now
  end
  -- This attempt takes the slot; the next waits a full spacing unless this one gives it back.
  redis.call('HSET', KEYS[3], 'slot', ARGV[1], 'prevSlot', email[3], 'slotHolder', ARGV[8])
elseif emailFailures > 0 and emailFailures + emailPending + 1 >= threshold then
  -- This attempt reaches the threshold, so it takes the slot too: otherwise an attempt arriving
  -- while it is unsettled would find the last failure's old slot free, and both would get through.
  redis.call('HSET', KEYS[3], 'slot', ARGV[1], 'prevSlot', email[3], 'slotHolder', ARGV[8])
end
redis.call('ZADD', KEYS[2], now, ARGV[8])
redis.call('PEXPIRE', KEYS[2], ARGV[7])
redis.call('ZADD', KEYS[4], now, ARGV[8])
redis.call('PEXPIRE', KEYS[4], ARGV[7])
return 0
`;

// KEYS as BEFORE_SIGN_IN. ARGV: now, address window, email quiet period, reservation id.
// The address window is fixed from its first failure; the email's quiet period restarts with every
// failure, and a failure also starts a new spacing slot.
const SIGN_IN_FAILED = `
local now = tonumber(ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[4])
redis.call('ZREM', KEYS[4], ARGV[4])
local start = tonumber(redis.call('HGET', KEYS[1], 'start'))
if start == nil or now - start >= tonumber(ARGV[2]) then
  redis.call('HSET', KEYS[1], 'start', ARGV[1], 'count', 1)
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
else
  redis.call('HINCRBY', KEYS[1], 'count', 1)
end
local last = tonumber(redis.call('HGET', KEYS[3], 'last'))
if last == nil or now - last >= tonumber(ARGV[3]) then
  redis.call('HSET', KEYS[3], 'count', 1, 'last', ARGV[1], 'slot', ARGV[1])
else
  redis.call('HINCRBY', KEYS[3], 'count', 1)
  redis.call('HSET', KEYS[3], 'last', ARGV[1], 'slot', ARGV[1])
end
redis.call('HDEL', KEYS[3], 'prevSlot', 'slotHolder')
redis.call('PEXPIRE', KEYS[3], ARGV[3])
return 0
`;

// KEYS as BEFORE_SIGN_IN. ARGV: reservation id.
// A released attempt that took the email's spacing slot hands it back, so an attempt that never
// reached a wrong-password verdict does not cost the account's next minute.
const SIGN_IN_RELEASED = `
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('ZREM', KEYS[4], ARGV[1])
if redis.call('HGET', KEYS[3], 'slotHolder') == ARGV[1] then
  redis.call('HSET', KEYS[3], 'slot', redis.call('HGET', KEYS[3], 'prevSlot'))
  redis.call('HDEL', KEYS[3], 'prevSlot', 'slotHolder')
end
return 0
`;

// KEYS as BEFORE_SIGN_IN. ARGV: reservation id.
// A right password ends the reservations, but a spacing slot it took stays taken.
const SIGN_IN_SUCCEEDED = `
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('ZREM', KEYS[4], ARGV[1])
if redis.call('HGET', KEYS[3], 'slotHolder') == ARGV[1] then
  redis.call('HDEL', KEYS[3], 'prevSlot', 'slotHolder')
end
return 0
`;

// KEYS: address registrations {start, count}. ARGV: now, limit, window.
const BEFORE_REGISTRATION = `
local now = tonumber(ARGV[1])
local window = redis.call('HMGET', KEYS[1], 'start', 'count')
local start = tonumber(window[1])
if start == nil or now - start >= tonumber(ARGV[3]) then
  redis.call('HSET', KEYS[1], 'start', ARGV[1], 'count', 1)
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
  return 0
end
if tonumber(window[2]) >= tonumber(ARGV[2]) then
  return start + tonumber(ARGV[3]) - now
end
redis.call('HINCRBY', KEYS[1], 'count', 1)
return 0
`;

// KEYS: one sorted set per limited key, each member a counted request scored by its time. ARGV:
// window, member, then each key's limit. A sliding log: a request is let through when every key
// holds fewer than its limit of requests younger than the window, so no burst at a window's edge can
// double the allowance. All keys are checked before any is written, so a request one of them refuses
// is recorded in none: a flood for one victim's email cannot also spend the address's allowance, nor
// the other way round. The reply is the wait until the oldest refusing request ages out.
// The time is Redis's own (TIME, ms), read once and used for every key of the call: every web
// instance then scores and ages requests on one clock, so a skewed instance clock can neither
// shorten a window nor make a request outlive it. Redis 5+ replicates a script by its effects, so
// reading TIME in it is allowed.
const SLIDING_LOG = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local window = tonumber(ARGV[1])
local wait = 0
for i, key in ipairs(KEYS) do
  redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
  if redis.call('ZCARD', key) >= tonumber(ARGV[i + 2]) then
    local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
    wait = math.max(wait, tonumber(oldest[2]) + window - now)
  end
end
if wait > 0 then
  return wait
end
for i, key in ipairs(KEYS) do
  redis.call('ZADD', key, now, ARGV[2])
  redis.call('PEXPIRE', key, window)
end
return 0
`;

// Without a trusted address (off Vercel, or no valid platform header) every client shares one
// bucket: stricter than per-client, but a spoofable header can never pick whose limit is used.
const UNKNOWN_ADDRESS = "unknown";

/** Keys carry a digest, never the address or the email itself. */
function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function refuseUnlessZero(waitMs: number): void {
  if (waitMs > 0) {
    throw new RateLimitedError(waitMs);
  }
}

export interface AccountLimitsConfig {
  readonly readEnv: () => Readonly<Record<string, string | undefined>>;
  readonly logger: Logger;
  /** Key prefix; production uses none, tests a namespace of their own. */
  readonly prefix?: string;
  /**
   * The sliding windows' lengths; production uses `RESET_REQUEST_WINDOW_MS` and
   * `PASSWORD_RESET_WINDOW_MS`. Injectable only so a test can wait one out: their clock is Redis's,
   * which a test cannot move.
   */
  readonly windowsMs?: {
    readonly resetRequest?: number;
    readonly passwordReset?: number;
  };
}

/** The limits over the shared Upstash store; its configuration is read on the first attempt. */
export function createAccountLimits({
  readEnv,
  logger,
  prefix = "",
  windowsMs = {},
}: AccountLimitsConfig): AccountLimitsFor {
  const resetRequestWindowMs = windowsMs.resetRequest ?? RESET_REQUEST_WINDOW_MS;
  const passwordResetWindowMs = windowsMs.passwordReset ?? PASSWORD_RESET_WINDOW_MS;
  const resolveClient = createLazyScriptClient({ readEnv, logger });
  return (headers) => {
    const address = digest(trustedAddress(headers, readEnv()) ?? UNKNOWN_ADDRESS);
    const addressKey = `${prefix}account:rate:sign-in-address:${address}`;
    const emailKey = (email: string) =>
      `${prefix}account:rate:sign-in-email:${digest(normalizeEmail(email))}`;
    const run = (script: string, keys: readonly string[], args: readonly (string | number)[]) =>
      resolveClient().evalInteger(script, keys, args);
    return {
      async beforeSignIn(email, at) {
        const reservation = randomUUID();
        const keys = [
          addressKey,
          `${addressKey}:reserved`,
          emailKey(email),
          `${emailKey(email)}:reserved`,
        ];
        refuseUnlessZero(
          await run(BEFORE_SIGN_IN, keys, [
            at.getTime(),
            SIGN_IN_FAILURES_PER_ADDRESS,
            SIGN_IN_ADDRESS_WINDOW_MS,
            SIGN_IN_FAILURES_PER_EMAIL,
            SIGN_IN_EMAIL_QUIET_MS,
            SIGN_IN_EMAIL_SPACING_MS,
            SIGN_IN_RESERVATION_MS,
            reservation,
          ]),
        );
        return {
          expiresAt: new Date(at.getTime() + SIGN_IN_RESERVATION_MS),
          async failed(failedAt) {
            await run(SIGN_IN_FAILED, keys, [
              failedAt.getTime(),
              SIGN_IN_ADDRESS_WINDOW_MS,
              SIGN_IN_EMAIL_QUIET_MS,
              reservation,
            ]);
          },
          async succeeded() {
            await run(SIGN_IN_SUCCEEDED, keys, [reservation]);
          },
          async release() {
            await run(SIGN_IN_RELEASED, keys, [reservation]);
          },
        };
      },
      async beforeRegistration(at) {
        refuseUnlessZero(
          await run(
            BEFORE_REGISTRATION,
            [`${prefix}account:rate:registration-address:${address}`],
            [at.getTime(), REGISTRATIONS_PER_ADDRESS, REGISTRATION_WINDOW_MS],
          ),
        );
      },
      async beforeResetRequest(email) {
        // Key names of their own: the fixed-window hashes the earlier names held would fail a
        // sorted-set command until they expired.
        refuseUnlessZero(
          await run(
            SLIDING_LOG,
            [
              `${prefix}account:rate:reset-request-email:${digest(normalizeEmail(email))}`,
              `${prefix}account:rate:reset-request-address:${address}`,
            ],
            [
              resetRequestWindowMs,
              randomUUID(),
              RESET_REQUESTS_PER_EMAIL,
              RESET_REQUESTS_PER_ADDRESS,
            ],
          ),
        );
      },
      async beforePasswordReset() {
        refuseUnlessZero(
          await run(
            SLIDING_LOG,
            [`${prefix}account:rate:password-reset-address:${address}`],
            [passwordResetWindowMs, randomUUID(), PASSWORD_RESETS_PER_ADDRESS],
          ),
        );
      },
    };
  };
}
