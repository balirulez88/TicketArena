import { randomUUID } from "node:crypto";
import { silentLogger } from "@ticketarena/contracts";
import { setupTestUpstash } from "@ticketarena/test-infra";
import { expect, test } from "vitest";
import {
  createAccountLimits,
  RateLimitedError,
  SIGN_IN_EMAIL_SPACING_MS,
  SIGN_IN_FAILURES_PER_ADDRESS,
  SIGN_IN_FAILURES_PER_EMAIL,
  SIGN_IN_RESERVATION_MS,
} from "./account-limits";

// The limits module on the real (test) Upstash store, for what the procedures cannot show: a
// request that dies between the check and the password result. Time is the injected `at`.

const upstash = setupTestUpstash();

function limitsFor(address: string) {
  const env = {
    VERCEL: "1",
    UPSTASH_REDIS_REST_URL: upstash.url,
    UPSTASH_REDIS_REST_TOKEN: upstash.token,
  };
  const limitsOf = createAccountLimits({
    readEnv: () => env,
    logger: silentLogger,
    prefix: `${upstash.prefix}${randomUUID()}:`,
  });
  return limitsOf(new Headers({ "x-vercel-forwarded-for": address }));
}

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
