import { randomUUID } from "node:crypto";
import { silentLogger } from "@ticketarena/contracts";
import { setupTestUpstash } from "@ticketarena/test-infra";
import { expect, test } from "vitest";
import {
  createAccountLimits,
  RateLimitedError,
  SIGN_IN_FAILURES_PER_ADDRESS,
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
