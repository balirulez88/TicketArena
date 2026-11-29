import { parseArgs } from "node:util";
import { z } from "zod";

const USAGE = [
  "Usage: loadtest fixture --run <id>",
  "       loadtest storm-report --event <event id> --admit-rate <per second>",
  "       loadtest hot-seat-report --event <event id> --since <ISO time>",
  "       loadtest verdict --scenario <queue-storm|hot-seat> --k6-status <exit status> < report.json",
].join("\n");

const databaseUrl = z.url({ protocol: /^postgres(ql)?$/ });

const schemas = {
  fixture: z.object({ DATABASE_URL: databaseUrl, run: z.string().trim().min(1) }),
  "storm-report": z.object({
    REDIS_URL: z.url({ protocol: /^rediss?$/ }),
    event: z.uuid(),
    "admit-rate": z.coerce.number().int().positive(),
  }),
  "hot-seat-report": z.object({
    DATABASE_URL: databaseUrl,
    event: z.uuid(),
    since: z.iso.datetime({ offset: true }),
  }),
  verdict: z.object({
    scenario: z.enum(["queue-storm", "hot-seat"]),
    "k6-status": z.coerce.number().int().min(0).max(255),
  }),
} as const;

export type LoadTestCommand =
  | { readonly kind: "fixture"; readonly databaseUrl: string; readonly runId: string }
  | {
      readonly kind: "storm-report";
      readonly redisUrl: string;
      readonly eventId: string;
      readonly admitRate: number;
    }
  | {
      readonly kind: "hot-seat-report";
      readonly databaseUrl: string;
      readonly eventId: string;
      readonly since: Date;
    }
  | {
      readonly kind: "verdict";
      readonly scenario: "queue-storm" | "hot-seat";
      readonly k6Status: number;
    };

function validated<T extends z.ZodType>(schema: T, input: Record<string, unknown>): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new Error(`${USAGE}\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

/**
 * Validates the `loadtest` command (docs/operations/load-tests.md) and the environment it needs,
 * naming every bad field at once. Each subcommand reads only the store it reports on.
 */
export function parseLoadTestCommand(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): LoadTestCommand {
  const { positionals, values } = parseArgs({
    args: [...argv],
    options: {
      run: { type: "string" },
      event: { type: "string" },
      "admit-rate": { type: "string" },
      since: { type: "string" },
      scenario: { type: "string" },
      "k6-status": { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });
  const input = { ...values, DATABASE_URL: env["DATABASE_URL"], REDIS_URL: env["REDIS_URL"] };
  switch (positionals[0]) {
    case "fixture": {
      const parsed = validated(schemas["fixture"], input);
      return { kind: "fixture", databaseUrl: parsed.DATABASE_URL, runId: parsed.run };
    }
    case "storm-report": {
      const parsed = validated(schemas["storm-report"], input);
      return {
        kind: "storm-report",
        redisUrl: parsed.REDIS_URL,
        eventId: parsed.event,
        admitRate: parsed["admit-rate"],
      };
    }
    case "hot-seat-report": {
      const parsed = validated(schemas["hot-seat-report"], input);
      return {
        kind: "hot-seat-report",
        databaseUrl: parsed.DATABASE_URL,
        eventId: parsed.event,
        since: new Date(parsed.since),
      };
    }
    case "verdict": {
      const parsed = validated(schemas["verdict"], input);
      return { kind: "verdict", scenario: parsed.scenario, k6Status: parsed["k6-status"] };
    }
    default:
      throw new Error(USAGE);
  }
}
