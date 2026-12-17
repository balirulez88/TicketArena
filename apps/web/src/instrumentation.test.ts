import { afterEach, describe, expect, test, vi } from "vitest";
import { register } from "./instrumentation";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("server start", () => {
  test.each(["-5", "0", "1.5", "soon"])(
    "an invalid CATALOG_CACHE_TTL_MS (%s) stops the start naming the variable",
    (invalid) => {
      vi.stubEnv("CATALOG_CACHE_TTL_MS", invalid);

      expect(() => register()).toThrow(/CATALOG_CACHE_TTL_MS/);
    },
  );

  test("starts with the default expiry when CATALOG_CACHE_TTL_MS is not set", () => {
    vi.stubEnv("CATALOG_CACHE_TTL_MS", undefined);

    expect(() => register()).not.toThrow();
  });

  test("starts with a valid CATALOG_CACHE_TTL_MS", () => {
    vi.stubEnv("CATALOG_CACHE_TTL_MS", "5000");

    expect(() => register()).not.toThrow();
  });
});

describe("server start with the mock mailbox", () => {
  test.each(["production", "preview", "development"])(
    "an enabled mailbox under VERCEL_ENV=%s stops the start naming MOCK_MAILBOX_ENABLED",
    (vercelEnv) => {
      vi.stubEnv("MOCK_MAILBOX_ENABLED", "true");
      vi.stubEnv("MOCK_MAILBOX_SECRET", "m".repeat(32));
      vi.stubEnv("VERCEL_ENV", vercelEnv);

      expect(() => register()).toThrow(/MOCK_MAILBOX_ENABLED/);
    },
  );

  test("an enabled mailbox with a short secret stops the start naming MOCK_MAILBOX_SECRET", () => {
    vi.stubEnv("MOCK_MAILBOX_ENABLED", "true");
    vi.stubEnv("MOCK_MAILBOX_SECRET", "short");
    vi.stubEnv("VERCEL_ENV", undefined);

    expect(() => register()).toThrow(/MOCK_MAILBOX_SECRET/);
  });

  test("starts with the mailbox enabled outside Vercel", () => {
    vi.stubEnv("MOCK_MAILBOX_ENABLED", "true");
    vi.stubEnv("MOCK_MAILBOX_SECRET", "m".repeat(32));
    vi.stubEnv("VERCEL_ENV", undefined);

    expect(() => register()).not.toThrow();
  });
});
