import { z } from "zod";

export type LoadTestScenario = "queue-storm" | "hot-seat";

export interface LoadTestVerdict {
  readonly scenario: LoadTestScenario;
  readonly passed: boolean;
  /** One line per failed criterion, naming the measured value; empty when the run passed. */
  readonly failures: readonly string[];
}

/** k6's exit status when a threshold of the scenario script failed. */
const K6_THRESHOLD_FAILED = 99;

// Only the fields a verdict reads: the reports carry more, and those are recorded, not judged.
const stormReport = z.object({
  admitRate: z.number(),
  admissions: z.number(),
  maxInAnySecond: z.number(),
  withinAdmitRate: z.boolean(),
});
const hotSeatReport = z.object({
  oversell: z.object({
    oversold: z.boolean(),
    seatsInSeveralLiveOrders: z.array(z.string()),
    soldSeatsWithoutOneConfirmedOrder: z.array(z.string()),
  }),
});

function parsed<T extends z.ZodType>(schema: T, report: unknown, scenario: string): z.output<T> {
  const result = schema.safeParse(report);
  if (!result.success) {
    throw new Error(`not a ${scenario} report:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

function k6Failure(k6Status: number): string[] {
  if (k6Status === 0) {
    return [];
  }
  return k6Status === K6_THRESHOLD_FAILED
    ? ["k6: a threshold failed (exit 99); see the run's k6.json"]
    : [`k6: exited with ${k6Status}; the run did not complete`];
}

/**
 * Judges one load-test run (ticket 39, docs/operations/load-tests.md) from k6's exit status and
 * the stores' report, so `infra/load/run.sh` can exit non-zero on a failed run.
 *
 * Queue storm: k6's thresholds hold the request-side criteria (no 5xx, refresh keeps the
 * position, no transport errors), the report the strict one-second admission limit over every
 * admission of the run, read from the admission log (freed admissions included).
 *
 * Hot seat: the only correctness criterion is zero oversell in the final database state. Its
 * 5xx are recorded, not judged (the hot-seat script has no threshold), and a final snapshot
 * cannot see two holds that overlapped on one seat and were gone by the end.
 */
export function loadTestVerdict(
  scenario: LoadTestScenario,
  k6Status: number,
  report: unknown,
): LoadTestVerdict {
  const failures = k6Failure(k6Status);
  if (scenario === "queue-storm") {
    const storm = parsed(stormReport, report, scenario);
    if (!storm.withinAdmitRate) {
      failures.push(
        `admissions: ${storm.maxInAnySecond} in one second exceed admitRate ${storm.admitRate} (of ${storm.admissions} admissions in the run's admission log)`,
      );
    }
  } else {
    const { oversell } = parsed(hotSeatReport, report, scenario);
    if (oversell.oversold) {
      failures.push(
        `oversell: ${oversell.seatsInSeveralLiveOrders.length} seats on several live orders, ${oversell.soldSeatsWithoutOneConfirmedOrder.length} sold seats without exactly one confirmed order`,
      );
    }
  }
  return { scenario, passed: failures.length === 0, failures };
}
