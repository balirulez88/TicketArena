import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test as base, expect, type Page } from "@playwright/test";
import pg from "pg";
import { type ExpectedFailure, judgeProblems, type Problem } from "./problems";

const artifactsDir =
  process.env["E2E_ARTIFACTS_DIR"] ?? join(import.meta.dirname, "..", "artifacts");

interface ShotRecord {
  readonly file: string;
  readonly page: string;
  readonly viewport: string;
  readonly state: string;
  readonly test: string;
}

/**
 * Saves a full-page screenshot and records what it shows in screenshots.json, the metadata a
 * visual reviewer reads next to the images (page, viewport, state).
 */
export async function capture(page: Page, name: string, state: string): Promise<void> {
  mkdirSync(artifactsDir, { recursive: true });
  const file = `${name}.png`;
  await page.screenshot({ path: join(artifactsDir, file), fullPage: true });
  const size = page.viewportSize();
  const index = join(artifactsDir, "screenshots.json");
  const records: ShotRecord[] = existsSync(index) ? JSON.parse(readFileSync(index, "utf8")) : [];
  records.push({
    file,
    page: new URL(page.url()).pathname,
    viewport: size === null ? "unknown" : `${size.width}x${size.height}`,
    state,
    test: base.info().title,
  });
  writeFileSync(index, `${JSON.stringify(records, null, 2)}\n`);
}

/** Runs one statement against the run's own database (never the development one). */
export async function sql(text: string, values: readonly unknown[] = []): Promise<void> {
  const url = process.env["E2E_DATABASE_URL"];
  if (url === undefined) {
    throw new Error("E2E_DATABASE_URL is not set; run the suite through `pnpm verify:e2e`");
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(text, [...values]);
  } finally {
    await client.end();
  }
}

/** A buyer's own browser context, watched for page errors, console errors and failed requests. */
export interface Buyer {
  readonly page: Page;
  /**
   * Declares the one refusal this buyer is meant to provoke (endpoint, status, business error).
   * Its response and the console line for it are then accepted; it must also actually happen.
   */
  expectFailure(expected: ExpectedFailure): void;
}

type Fixtures = {
  /** Opens a fresh buyer (own cookies, so its own session and queue place). */
  buyer: () => Promise<Buyer>;
};

/**
 * Records everything that went wrong in `page`: page errors, console errors, requests that failed
 * outright and HTTP error responses (4xx/5xx, which `requestfailed` never reports), each with the
 * URL it concerns so an expectation can match exactly one endpoint.
 */
function watch(page: Page): Promise<Problem>[] {
  const problems: Promise<Problem>[] = [];
  const add = (problem: Problem) => problems.push(Promise.resolve(problem));
  page.on("pageerror", (error) => add({ kind: "page", text: `page error: ${error.message}` }));
  page.on("console", (message) => {
    if (message.type() === "error") {
      const url = message.location().url;
      add({ kind: "console", text: `console error: ${message.text()} (${url})`, url });
    }
  });
  page.on("requestfailed", (request) => {
    const reason = request.failure()?.errorText ?? "unknown";
    // Polls cut short by a navigation or reload are not failures.
    if (!reason.includes("ERR_ABORTED")) {
      add({
        kind: "requestfailed",
        text: `request failed: ${request.method()} ${request.url()}: ${reason}`,
        url: request.url(),
      });
    }
  });
  page.on("response", (response) => {
    if (response.status() >= 400) {
      const request = response.request();
      problems.push(
        response
          .text()
          .catch(() => "")
          .then((body) => ({
            kind: "http",
            text: `HTTP ${response.status()}: ${request.method()} ${response.url()} ${body.slice(0, 300)}`,
            url: response.url(),
            status: response.status(),
            body,
          })),
      );
    }
  });
  return problems;
}

export const test = base.extend<Fixtures>({
  buyer: async ({ browser }, use) => {
    const watched: Promise<Problem>[][] = [];
    const expectations: ExpectedFailure[][] = [];
    const contexts: Awaited<ReturnType<typeof browser.newContext>>[] = [];
    await use(async () => {
      const context = await browser.newContext();
      contexts.push(context);
      const page = await context.newPage();
      const expected: ExpectedFailure[] = [];
      watched.push(watch(page));
      expectations.push(expected);
      return { page, expectFailure: (failure) => expected.push(failure) };
    });
    // Each buyer is judged against its own expectations only; response bodies are read before
    // the contexts close and take them with them.
    const verdicts = await Promise.all(
      watched.map(async (problems, index) =>
        judgeProblems(await Promise.all(problems), expectations[index] ?? []),
      ),
    );
    for (const context of contexts) {
      await context.close();
    }
    expect(
      verdicts.flatMap((verdict) => verdict.unexpected),
      "console errors, page errors, failed requests or HTTP errors",
    ).toEqual([]);
    expect(
      verdicts.flatMap((verdict) => verdict.unmet),
      "expected refusals that never happened",
    ).toEqual([]);
  },
});

export { expect };
