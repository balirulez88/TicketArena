import { describe, expect, test } from "vitest";
import {
  parseAdminEnv,
  parseAdmissionEnv,
  parseCatalogCacheEnv,
  parseDatabaseEnv,
  parseMetricsEnv,
  parseMockMailboxEnv,
  parseQueueEnv,
  parseServerEnv,
  parseSessionEnv,
  parseWorkerHealthEnv,
} from "./env";

const validEnv = {
  DATABASE_URL: "postgresql://user:pass@db.example.com/ticketarena?sslmode=require",
  UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
  UPSTASH_REDIS_REST_TOKEN: "token",
  REDIS_URL: "rediss://default:secret@example.upstash.io:6379",
  SESSION_SECRET: "s".repeat(32),
  ADMISSION_SECRET: "a".repeat(32),
  ADMIN_PASSWORD: "correct horse battery",
};

describe("parseServerEnv", () => {
  test("accepts a complete, well-formed environment", () => {
    expect(parseServerEnv(validEnv).UPSTASH_REDIS_REST_TOKEN).toBe("token");
  });

  test("names the missing variable when configuration is incomplete", () => {
    const { UPSTASH_REDIS_REST_TOKEN: _omitted, ...incomplete } = validEnv;
    expect(() => parseServerEnv(incomplete)).toThrow(/UPSTASH_REDIS_REST_TOKEN/);
  });

  test("rejects a database URL that is not Postgres", () => {
    expect(() => parseServerEnv({ ...validEnv, DATABASE_URL: "mysql://db.example.com/x" })).toThrow(
      /DATABASE_URL/,
    );
  });

  test("names SESSION_SECRET when it is missing", () => {
    const { SESSION_SECRET: _omitted, ...incomplete } = validEnv;
    expect(() => parseServerEnv(incomplete)).toThrow(/SESSION_SECRET/);
  });

  test("names SESSION_SECRET when it is shorter than 32 bytes", () => {
    expect(() => parseServerEnv({ ...validEnv, SESSION_SECRET: "short" })).toThrow(
      /SESSION_SECRET/,
    );
  });
});

describe("parseServerEnv ADMISSION_SECRET", () => {
  test("names ADMISSION_SECRET when it is missing", () => {
    const { ADMISSION_SECRET: _omitted, ...incomplete } = validEnv;
    expect(() => parseServerEnv(incomplete)).toThrow(/ADMISSION_SECRET/);
  });

  test("names ADMISSION_SECRET when it is shorter than 32 bytes", () => {
    expect(() => parseServerEnv({ ...validEnv, ADMISSION_SECRET: "a".repeat(31) })).toThrow(
      /ADMISSION_SECRET/,
    );
  });

  test("counts bytes, not characters", () => {
    // 16 two-byte characters are 32 bytes.
    expect(parseServerEnv({ ...validEnv, ADMISSION_SECRET: "é".repeat(16) }).ADMISSION_SECRET).toBe(
      "é".repeat(16),
    );
  });
});

describe("parseAdmissionEnv", () => {
  test("returns the admission secret, ignoring unrelated variables", () => {
    expect(parseAdmissionEnv({ ADMISSION_SECRET: "a".repeat(32), REDIS_URL: "" })).toEqual({
      ADMISSION_SECRET: "a".repeat(32),
    });
  });

  test("names ADMISSION_SECRET when it is missing", () => {
    expect(() => parseAdmissionEnv({})).toThrow(/ADMISSION_SECRET/);
  });
});

describe("parseServerEnv ADMIN_PASSWORD", () => {
  test("names ADMIN_PASSWORD when it is missing", () => {
    const { ADMIN_PASSWORD: _omitted, ...incomplete } = validEnv;
    expect(() => parseServerEnv(incomplete)).toThrow(/ADMIN_PASSWORD/);
  });

  test("names ADMIN_PASSWORD when it is shorter than 12 characters", () => {
    expect(() => parseServerEnv({ ...validEnv, ADMIN_PASSWORD: "short" })).toThrow(
      /ADMIN_PASSWORD/,
    );
  });
});

describe("parseAdminEnv", () => {
  test("returns the admin password and session secret, ignoring unrelated variables", () => {
    expect(
      parseAdminEnv({
        ADMIN_PASSWORD: "correct horse battery",
        SESSION_SECRET: "s".repeat(32),
        REDIS_URL: "",
      }),
    ).toEqual({ ADMIN_PASSWORD: "correct horse battery", SESSION_SECRET: "s".repeat(32) });
  });

  test("names ADMIN_PASSWORD when it is missing", () => {
    expect(() => parseAdminEnv({ SESSION_SECRET: "s".repeat(32) })).toThrow(/ADMIN_PASSWORD/);
  });
});

describe("parseSessionEnv", () => {
  test("ignores unrelated missing or invalid variables", () => {
    expect(
      parseSessionEnv({ SESSION_SECRET: "s".repeat(32), UPSTASH_REDIS_REST_TOKEN: "" }),
    ).toEqual({ SESSION_SECRET: "s".repeat(32) });
  });

  test("names SESSION_SECRET when it is missing", () => {
    expect(() => parseSessionEnv({})).toThrow(/SESSION_SECRET/);
  });
});

describe("parseMetricsEnv", () => {
  const valid = {
    UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
    UPSTASH_REDIS_REST_TOKEN: "t",
  };

  test("accepts a valid URL and token and ignores unrelated variables", () => {
    expect(parseMetricsEnv({ ...valid, SESSION_SECRET: "short" })).toEqual(valid);
  });

  test("names UPSTASH_REDIS_REST_URL when it is missing", () => {
    expect(() => parseMetricsEnv({ UPSTASH_REDIS_REST_TOKEN: "t" })).toThrow(
      /UPSTASH_REDIS_REST_URL/,
    );
  });

  test("names UPSTASH_REDIS_REST_URL when it is not https", () => {
    expect(() =>
      parseMetricsEnv({ ...valid, UPSTASH_REDIS_REST_URL: "http://example.upstash.io" }),
    ).toThrow(/UPSTASH_REDIS_REST_URL/);
  });

  test("accepts plain http only for a local endpoint", () => {
    for (const url of ["http://localhost:8079", "http://127.0.0.1:8079", "http://[::1]:8079"]) {
      expect(
        parseMetricsEnv({ ...valid, UPSTASH_REDIS_REST_URL: url }).UPSTASH_REDIS_REST_URL,
      ).toBe(url);
    }
    expect(() =>
      parseMetricsEnv({ ...valid, UPSTASH_REDIS_REST_URL: "http://redis-http:80" }),
    ).toThrow(/UPSTASH_REDIS_REST_URL/);
  });

  test("names UPSTASH_REDIS_REST_URL when it is not a URL at all", () => {
    expect(() => parseMetricsEnv({ ...valid, UPSTASH_REDIS_REST_URL: "not a url" })).toThrow(
      /UPSTASH_REDIS_REST_URL/,
    );
  });

  test("names UPSTASH_REDIS_REST_TOKEN when it is empty", () => {
    expect(() => parseMetricsEnv({ ...valid, UPSTASH_REDIS_REST_TOKEN: "" })).toThrow(
      /UPSTASH_REDIS_REST_TOKEN/,
    );
  });
});

describe("parseQueueEnv", () => {
  test("accepts a redis or rediss URL and ignores unrelated variables", () => {
    expect(parseQueueEnv({ REDIS_URL: "redis://localhost:6379", SESSION_SECRET: "x" })).toEqual({
      REDIS_URL: "redis://localhost:6379",
      REDIS_CONNECT_TIMEOUT_MS: 2000,
      REDIS_COMMAND_TIMEOUT_MS: 1000,
    });
    expect(parseQueueEnv({ REDIS_URL: "rediss://example.upstash.io:6379" }).REDIS_URL).toBe(
      "rediss://example.upstash.io:6379",
    );
  });

  test("reads the Redis timeouts and names one that is not a positive integer", () => {
    const url = { REDIS_URL: "redis://localhost:6379" };
    expect(
      parseQueueEnv({ ...url, REDIS_CONNECT_TIMEOUT_MS: "500", REDIS_COMMAND_TIMEOUT_MS: "250" }),
    ).toMatchObject({ REDIS_CONNECT_TIMEOUT_MS: 500, REDIS_COMMAND_TIMEOUT_MS: 250 });
    expect(() => parseQueueEnv({ ...url, REDIS_CONNECT_TIMEOUT_MS: "0" })).toThrow(
      /REDIS_CONNECT_TIMEOUT_MS/,
    );
    expect(() => parseQueueEnv({ ...url, REDIS_COMMAND_TIMEOUT_MS: "soon" })).toThrow(
      /REDIS_COMMAND_TIMEOUT_MS/,
    );
  });

  test("names REDIS_URL when it is missing or not a Redis URL", () => {
    expect(() => parseQueueEnv({})).toThrow(/REDIS_URL/);
    expect(() => parseQueueEnv({ REDIS_URL: "https://example.upstash.io" })).toThrow(/REDIS_URL/);
  });
});

describe("parseDatabaseEnv", () => {
  const url = "postgresql://user:pass@localhost:5432/ticketarena";

  test("defaults DATABASE_DRIVER to neon", () => {
    expect(parseDatabaseEnv({ DATABASE_URL: url })).toEqual({
      DATABASE_URL: url,
      DATABASE_DRIVER: "neon",
    });
  });

  test("accepts pg for a local Postgres", () => {
    expect(parseDatabaseEnv({ DATABASE_URL: url, DATABASE_DRIVER: "pg" }).DATABASE_DRIVER).toBe(
      "pg",
    );
  });

  test("names DATABASE_DRIVER when it is neither neon nor pg", () => {
    expect(() => parseDatabaseEnv({ DATABASE_URL: url, DATABASE_DRIVER: "PG" })).toThrow(
      /DATABASE_DRIVER/,
    );
  });
});

describe("parseDatabaseEnv in production (ADR 0013)", () => {
  const pooled =
    "postgresql://app:secret@ep-quiet-bird-a1b2c3-pooler.eu-central-1.aws.neon.tech/ticketarena?sslmode=require";
  const direct =
    "postgresql://app:secret@ep-quiet-bird-a1b2c3.eu-central-1.aws.neon.tech/ticketarena?sslmode=require";

  test("a Neon pooled URL with no driver set runs on the Neon serverless adapter", () => {
    expect(parseDatabaseEnv({ DATABASE_URL: pooled })).toEqual({
      DATABASE_URL: pooled,
      DATABASE_DRIVER: "neon",
    });
  });

  test("names DATABASE_URL when it is a direct Neon endpoint instead of the pooled one", () => {
    expect(() => parseDatabaseEnv({ DATABASE_URL: direct })).toThrow(/pooled[\s\S]*DATABASE_URL/);
    expect(() => parseServerEnv({ ...validEnv, DATABASE_URL: direct })).toThrow(/DATABASE_URL/);
  });

  test("a direct Neon endpoint is refused whichever driver is configured", () => {
    expect(() => parseDatabaseEnv({ DATABASE_URL: direct, DATABASE_DRIVER: "pg" })).toThrow(
      /DATABASE_URL/,
    );
  });
});

describe("parseWorkerHealthEnv", () => {
  test("is optional for the server as a whole", () => {
    expect(parseServerEnv(validEnv).WORKER_HEALTH_URL).toBeUndefined();
  });

  test("returns the worker health URL", () => {
    expect(
      parseWorkerHealthEnv({ WORKER_HEALTH_URL: "http://worker.internal:8080/health" }),
    ).toEqual({ WORKER_HEALTH_URL: "http://worker.internal:8080/health" });
  });

  test("names WORKER_HEALTH_URL when it is missing or not an http(s) URL", () => {
    expect(() => parseWorkerHealthEnv({})).toThrow(/WORKER_HEALTH_URL/);
    expect(() => parseWorkerHealthEnv({ WORKER_HEALTH_URL: "nats://worker:4222" })).toThrow(
      /WORKER_HEALTH_URL/,
    );
    expect(() => parseServerEnv({ ...validEnv, WORKER_HEALTH_URL: "not a url" })).toThrow(
      /WORKER_HEALTH_URL/,
    );
  });
});

describe("parseCatalogCacheEnv", () => {
  const url = { REDIS_URL: "redis://localhost:6379" };

  test("defaults CATALOG_CACHE_TTL_MS to 30 seconds, here and for the server as a whole", () => {
    expect(parseCatalogCacheEnv({ ...url, SESSION_SECRET: "x" })).toEqual({
      ...url,
      REDIS_CONNECT_TIMEOUT_MS: 2000,
      REDIS_COMMAND_TIMEOUT_MS: 1000,
      CATALOG_CACHE_TTL_MS: 30_000,
    });
    expect(parseServerEnv(validEnv).CATALOG_CACHE_TTL_MS).toBe(30_000);
  });

  test("reads CATALOG_CACHE_TTL_MS", () => {
    expect(
      parseCatalogCacheEnv({ ...url, CATALOG_CACHE_TTL_MS: "5000" }).CATALOG_CACHE_TTL_MS,
    ).toBe(5000);
  });

  test("names CATALOG_CACHE_TTL_MS when it is not a positive integer", () => {
    for (const invalid of ["0", "-1", "1.5", "soon"]) {
      expect(() => parseCatalogCacheEnv({ ...url, CATALOG_CACHE_TTL_MS: invalid })).toThrow(
        /CATALOG_CACHE_TTL_MS/,
      );
      expect(() => parseServerEnv({ ...validEnv, CATALOG_CACHE_TTL_MS: invalid })).toThrow(
        /CATALOG_CACHE_TTL_MS/,
      );
    }
  });

  test("names REDIS_URL when it is missing", () => {
    expect(() => parseCatalogCacheEnv({})).toThrow(/REDIS_URL/);
  });
});

describe("parseServerEnv mock mailbox", () => {
  const MAILBOX_SECRET = "m".repeat(32);

  test("is off when MOCK_MAILBOX_ENABLED is not set, without needing a secret", () => {
    expect(() => parseServerEnv(validEnv)).not.toThrow();
    expect(parseMockMailboxEnv(validEnv)).toEqual({ enabled: false });
  });

  test("is off for MOCK_MAILBOX_ENABLED=false", () => {
    expect(parseMockMailboxEnv({ MOCK_MAILBOX_ENABLED: "false" })).toEqual({ enabled: false });
  });

  test("is on for MOCK_MAILBOX_ENABLED=true with a secret of at least 32 bytes", () => {
    const env = { ...validEnv, MOCK_MAILBOX_ENABLED: "true", MOCK_MAILBOX_SECRET: MAILBOX_SECRET };

    expect(() => parseServerEnv(env)).not.toThrow();
    expect(parseMockMailboxEnv(env)).toEqual({ enabled: true, secret: MAILBOX_SECRET });
  });

  test("names MOCK_MAILBOX_ENABLED when it is neither true nor false", () => {
    expect(() => parseServerEnv({ ...validEnv, MOCK_MAILBOX_ENABLED: "yes" })).toThrow(
      /MOCK_MAILBOX_ENABLED/,
    );
  });

  test("names MOCK_MAILBOX_SECRET when the mailbox is enabled without one", () => {
    const env = { ...validEnv, MOCK_MAILBOX_ENABLED: "true" };

    expect(() => parseServerEnv(env)).toThrow(/MOCK_MAILBOX_SECRET/);
    expect(() => parseMockMailboxEnv(env)).toThrow(/MOCK_MAILBOX_SECRET/);
  });

  test("names MOCK_MAILBOX_SECRET when it is shorter than 32 bytes", () => {
    const env = { ...validEnv, MOCK_MAILBOX_ENABLED: "true", MOCK_MAILBOX_SECRET: "m".repeat(31) };

    expect(() => parseServerEnv(env)).toThrow(/MOCK_MAILBOX_SECRET/);
    expect(() => parseMockMailboxEnv(env)).toThrow(/MOCK_MAILBOX_SECRET/);
  });

  test.each(["production", "preview", "development"])(
    "refuses an enabled mailbox under VERCEL_ENV=%s, naming MOCK_MAILBOX_ENABLED",
    (vercelEnv) => {
      const env = {
        ...validEnv,
        MOCK_MAILBOX_ENABLED: "true",
        MOCK_MAILBOX_SECRET: MAILBOX_SECRET,
        VERCEL_ENV: vercelEnv,
      };

      expect(() => parseServerEnv(env)).toThrow(/MOCK_MAILBOX_ENABLED/);
      expect(() => parseServerEnv(env)).toThrow(/VERCEL_ENV/);
      expect(() => parseMockMailboxEnv(env)).toThrow(/MOCK_MAILBOX_ENABLED/);
    },
  );

  test("a disabled mailbox is fine on Vercel", () => {
    expect(() => parseServerEnv({ ...validEnv, VERCEL_ENV: "production" })).not.toThrow();
  });
});

describe("the mock mailbox key format", () => {
  const enabled = (secret: string) => ({
    ...validEnv,
    MOCK_MAILBOX_ENABLED: "true",
    MOCK_MAILBOX_SECRET: secret,
  });

  test.each([
    ["the E2E runner's 64 hex characters", "ab".repeat(32)],
    ["the local stack's key", "local-stack-mock-mailbox-secret-0123456789abcdef"],
    [".env.test.example's key", "test-mock-mailbox-secret-0123456789abcdef"],
    ["every visible ASCII character", "!\"#$%&'()*+,-./0123456789:;<=>?@AZ[\\]^_`az{|}~"],
    ["256 characters", "k".repeat(256)],
  ])("accepts %s", (_case, secret) => {
    expect(() => parseServerEnv(enabled(secret))).not.toThrow();
    expect(parseMockMailboxEnv(enabled(secret))).toEqual({ enabled: true, secret });
  });

  test.each([
    ["a leading space", ` ${"m".repeat(32)}`],
    ["a trailing space", `${"m".repeat(32)} `],
    ["a space inside", `${"m".repeat(16)} ${"m".repeat(16)}`],
    ["a tab", `${"m".repeat(32)}\t`],
    ["a non-ASCII letter (32 bytes, 16 characters)", "é".repeat(16)],
    ["an emoji", `${"m".repeat(32)}\u{1F511}`],
    ["more than 256 characters", "k".repeat(257)],
  ])(
    "refuses an enabled mailbox whose secret has %s, naming MOCK_MAILBOX_SECRET",
    (_case, secret) => {
      expect(() => parseServerEnv(enabled(secret))).toThrow(/MOCK_MAILBOX_SECRET/);
      expect(() => parseMockMailboxEnv(enabled(secret))).toThrow(/MOCK_MAILBOX_SECRET/);
    },
  );

  test("a leftover short or malformed secret does not stop the app while the mailbox is off", () => {
    for (const leftover of ["short", " spaced key that is long enough to pass ", "é".repeat(16)]) {
      for (const off of [{}, { MOCK_MAILBOX_ENABLED: "false" }]) {
        const env = { ...validEnv, ...off, MOCK_MAILBOX_SECRET: leftover };

        expect(() => parseServerEnv(env)).not.toThrow();
        expect(parseMockMailboxEnv(env)).toEqual({ enabled: false });
      }
    }
  });
});

describe("the mock mailbox on Vercel without VERCEL_ENV", () => {
  test("refuses an enabled mailbox when VERCEL=1, naming MOCK_MAILBOX_ENABLED and VERCEL", () => {
    const env = {
      ...validEnv,
      MOCK_MAILBOX_ENABLED: "true",
      MOCK_MAILBOX_SECRET: "m".repeat(32),
      VERCEL: "1",
    };

    expect(() => parseServerEnv(env)).toThrow(/MOCK_MAILBOX_ENABLED/);
    expect(() => parseServerEnv(env)).toThrow(/VERCEL/);
    expect(() => parseMockMailboxEnv(env)).toThrow(/MOCK_MAILBOX_ENABLED/);
  });

  test("a disabled mailbox is fine with VERCEL=1", () => {
    expect(() => parseServerEnv({ ...validEnv, VERCEL: "1" })).not.toThrow();
  });
});
