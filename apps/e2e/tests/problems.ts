// What a buyer's browser saw go wrong, and which of it a test expected. Kept free of imports (and
// of TypeScript-only runtime syntax) so tooling/e2e-problems.test.mjs runs it under plain Node.

/** One problem seen in a buyer's browser. */
export interface Problem {
  readonly kind: "page" | "console" | "requestfailed" | "http";
  /** How the problem reads in a failure message. */
  readonly text: string;
  /** The request's URL (console errors: the resource the browser failed to load). */
  readonly url?: string;
  readonly status?: number;
  /** The response body of an HTTP error, where the server names its business error. */
  readonly body?: string;
}

/** A refusal the test provokes on purpose: exactly this endpoint, status and business error. */
export interface ExpectedFailure {
  /** The URL path, e.g. `/api/trpc/booking.placeOrder`. */
  readonly path: string;
  readonly status: number;
  /** The `domainCode` the server's error formatter puts in the body, e.g. `HOLD_EXPIRED`. */
  readonly domainCode: string;
}

function pathOf(url: string | undefined): string | undefined {
  if (url === undefined) {
    return undefined;
  }
  try {
    return new URL(url).pathname;
  } catch {
    return undefined;
  }
}

/**
 * Whether `problem` is part of `expected`: the HTTP error response itself (path, status and the
 * business error in its body), or the console line the browser logs for that same response.
 */
function isPartOf(problem: Problem, expected: ExpectedFailure): boolean {
  if (pathOf(problem.url) !== expected.path) {
    return false;
  }
  if (problem.kind === "http") {
    return (
      problem.status === expected.status &&
      (problem.body ?? "").includes(`"domainCode":"${expected.domainCode}"`)
    );
  }
  return problem.kind === "console" && problem.text.includes(`status of ${expected.status} `);
}

const describe = (expected: ExpectedFailure): string =>
  `HTTP ${expected.status} ${expected.domainCode} from ${expected.path}`;

/**
 * Splits what the browser saw into problems no expectation covers (`unexpected`) and
 * expectations whose HTTP response never came (`unmet`); a passing test has neither.
 */
export function judgeProblems(
  problems: readonly Problem[],
  expectations: readonly ExpectedFailure[],
): { unexpected: string[]; unmet: string[] } {
  const unexpected = problems
    .filter((problem) => !expectations.some((expected) => isPartOf(problem, expected)))
    .map((problem) => problem.text);
  const unmet = expectations
    .filter(
      (expected) =>
        !problems.some((problem) => problem.kind === "http" && isPartOf(problem, expected)),
    )
    .map(describe);
  return { unexpected, unmet };
}
