import { randomUUID } from "node:crypto";
import { silentLogger } from "@ticketarena/contracts";
import { setupTestUpstash } from "@ticketarena/test-infra";
import { expect, test } from "vitest";
import {
  type AccountLimitsConfig,
  createAccountLimits,
  PASSWORD_RESET_WINDOW_MS,
  PASSWORD_RESETS_PER_ADDRESS,
  RateLimitedError,
  RESET_REQUEST_WINDOW_MS,
  RESET_REQUESTS_PER_ADDRESS,
  RESET_REQUESTS_PER_EMAIL,
  SIGN_IN_EMAIL_SPACING_MS,
  SIGN_IN_FAILURES_PER_ADDRESS,
  SIGN_IN_FAILURES_PER_EMAIL,
  SIGN_IN_RESERVATION_MS,
} from "./account-limits";

// The limits module on the real (test) Upstash store, for what the procedures cannot show: a
// request that dies between the check and the password result, and the sliding windows' edge. The
// sign-in limits' time is the injected `at`; the sliding logs read Redis's own clock, which a test
// cannot move, so they run on a short window in real time, every wait measured from the limit's own
// answer and kept a margin away from the next edge.

const upstash = setupTestUpstash();

/** A sliding window short enough to wait out in a test. */
const SHORT_WINDOW_MS = 2500;
/** How long after the first batch the newer request is counted: it ages out this much later. */
const GAP_MS = 1250;
/** How far past an edge a test waits, and so how far each edge is kept from the next. */
const MARGIN_MS = 300;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function limitsFor(address: string, windowsMs?: AccountLimitsConfig["windowsMs"]) {
  const env = {
    VERCEL: "1",
    UPSTASH_REDIS_REST_URL: upstash.url,
    UPSTASH_REDIS_REST_TOKEN: upstash.token,
  };
  const limitsOf = createAccountLimits({
    readEnv: () => env,
    logger: silentLogger,
    prefix: `${upstash.prefix}${randomUUID()}:`,
    ...(windowsMs === undefined ? {} : { windowsMs }),
  });
  return limitsOf(new Headers({ "x-vercel-forwarded-for": address }));
}

// The windows the tests below shorten, pinned to the spec's lengths: reset requests within an
// hour, reset link redemptions within 15 minutes.
test("production windows: reset requests slide over 60 minutes, reset link redemptions over 15", () => {
  expect(RESET_REQUEST_WINDOW_MS).toBe(60 * 60_000);
  expect(PASSWORD_RESET_WINDOW_MS).toBe(15 * 60_000);
});

test("an attempt that is never settled holds its slot only for the reservation bound", async () => {
  const limits = limitsFor("203.0.113.30");
  const start = new Date("2027-01-01T10:00:00.000Z").getTime();

  // Twenty requests that each died after the check: none failed, none was released.
  for (let attempt = 0; attempt < SIGN_IN_FAILURES_PER_ADDRESS; attempt += 1) {
    await limits.beforeSignIn(`buyer-${randomUUID()}@example.com`, new Date(start));
  }

  const refusal = await limits
    .beforeSignIn(`buyer-${randomUUID()}@example.com`, new Date(start + SIGN_IN_RESERVATION_MS - 1))
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  expect(refusal).toBeInstanceOf(RateLimitedError);
  expect(refusal).toMatchObject({ retryAfterMs: 1 });

  await limits.beforeSignIn(
    `buyer-${randomUUID()}@example.com`,
    new Date(start + SIGN_IN_RESERVATION_MS),
  );
});

test("after four failures and a quiet minute, of many concurrent attempts for one email only one reaches the password check", async () => {
  const limits = limitsFor("203.0.113.31");
  const email = `buyer-${randomUUID()}@example.com`;
  const start = new Date("2027-01-01T10:00:00.000Z").getTime();
  for (let failure = 0; failure < SIGN_IN_FAILURES_PER_EMAIL - 1; failure += 1) {
    await (await limits.beforeSignIn(email, new Date(start))).failed(new Date(start));
  }

  // The last failure's spacing slot has long passed: the attempt that reaches the threshold must
  // take the slot itself, or a second one would find the old slot free while the first is unsettled.
  const later = new Date(start + 2 * SIGN_IN_EMAIL_SPACING_MS);
  const outcomes = await Promise.allSettled(
    Array.from({ length: 10 }, () => limits.beforeSignIn(email, later)),
  );

  expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") {
      expect(outcome.reason).toBeInstanceOf(RateLimitedError);
    }
  }
});

test("an attempt that reaches the threshold and is given back frees the slot for the next one", async () => {
  const limits = limitsFor("203.0.113.32");
  const email = `buyer-${randomUUID()}@example.com`;
  const start = new Date("2027-01-01T10:00:00.000Z").getTime();
  for (let failure = 0; failure < SIGN_IN_FAILURES_PER_EMAIL - 1; failure += 1) {
    await (await limits.beforeSignIn(email, new Date(start))).failed(new Date(start));
  }
  const later = new Date(start + 2 * SIGN_IN_EMAIL_SPACING_MS);

  // An error before the password verdict: the attempt costs the account nothing.
  await (await limits.beforeSignIn(email, later)).release();

  await limits.beforeSignIn(email, later);
});

test("an attempt that settles after its reservation expired is told so", async () => {
  const limits = limitsFor("203.0.113.33");
  const at = new Date("2027-01-01T10:00:00.000Z");

  const attempt = await limits.beforeSignIn(`buyer-${randomUUID()}@example.com`, at);

  expect(attempt.expiresAt).toEqual(new Date(at.getTime() + SIGN_IN_RESERVATION_MS));
});

const refusalOf = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("the request was let through");
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(RateLimitedError);
      return error as RateLimitedError;
    },
  );

/**
 * A sliding log over `SHORT_WINDOW_MS`: `limit - 1` requests at t0, one at t0 + `GAP_MS`, and the
 * next refused. Once the t0 requests age out, `limit - 1` are let through again while the t0 +
 * `GAP_MS` one still counts, and the next is refused: a fixed window starting at t0 would let `limit`
 * through.
 *
 * Every wait is measured on this process's clock from when the requests it waits on had finished,
 * so slow requests (a loaded runner, Upstash REST round trips) only shorten the time to spare, never
 * leave a t0 request in the window. The batches are sent at once to keep that spread small; the only
 * budget is the second batch and its refusal, which must finish within `GAP_MS - MARGIN_MS` of the
 * wake-up, before the newer request ages out.
 */
async function expectSlidingEdge(limit: number, request: () => Promise<void>): Promise<void> {
  const batch = () => Promise.all(Array.from({ length: limit - 1 }, () => request()));

  await batch();
  // Redis counted every t0 request no later than this.
  const firstBatchDone = Date.now();
  await sleep(GAP_MS);
  await request();
  const refused = await refusalOf(request());
  // The wait is until the oldest t0 request ages out: within the window, and at most a window after
  // the first batch, so no later than a full window minus the gap from now.
  expect(refused.retryAfterMs).toBeGreaterThan(0);
  expect(refused.retryAfterMs).toBeLessThanOrEqual(SHORT_WINDOW_MS - GAP_MS);

  // Past every t0 request's edge; the newer one ages out about `GAP_MS - MARGIN_MS` later.
  await sleep(firstBatchDone + SHORT_WINDOW_MS + MARGIN_MS - Date.now());
  await batch();
  await refusalOf(request());
}

test("reset requests for one email slide on Redis's clock: one ages out a window after it was counted, the others stay", async () => {
  const limits = limitsFor("203.0.113.34", { resetRequest: SHORT_WINDOW_MS });
  const email = `buyer-${randomUUID()}@example.com`;

  await expectSlidingEdge(RESET_REQUESTS_PER_EMAIL, () => limits.beforeResetRequest(email));
});

test("reset requests from one address slide on Redis's clock, whatever the emails", async () => {
  const limits = limitsFor("203.0.113.36", { resetRequest: SHORT_WINDOW_MS });

  await expectSlidingEdge(RESET_REQUESTS_PER_ADDRESS, () =>
    limits.beforeResetRequest(`buyer-${randomUUID()}@example.com`),
  );
});

test("reset link redemptions from one address slide on Redis's clock", async () => {
  const limits = limitsFor("203.0.113.35", { passwordReset: SHORT_WINDOW_MS });

  await expectSlidingEdge(PASSWORD_RESETS_PER_ADDRESS, () => limits.beforePasswordReset());
});
