import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test as base, expect, type Page } from "@playwright/test";
import pg from "pg";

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
  /** Problems seen so far, minus those `allow` accepts. */
  readonly problems: string[];
}

type Fixtures = {
  /** Problems a test expects, e.g. the 4xx the server answers to an expired hold. */
  allowed: RegExp[];
  /** Opens a fresh buyer (own cookies, so its own session and queue place). */
  buyer: () => Promise<Buyer>;
};

export const test = base.extend<Fixtures>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright fixtures take their dependencies first.
  allowed: async ({}, use) => {
    await use([]);
  },
  buyer: async ({ browser, allowed }, use) => {
    const buyers: Buyer[] = [];
    const contexts: Awaited<ReturnType<typeof browser.newContext>>[] = [];
    await use(async () => {
      const context = await browser.newContext();
      contexts.push(context);
      const page = await context.newPage();
      const problems: string[] = [];
      page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
      page.on("console", (message) => {
        if (message.type() === "error") {
          problems.push(`console error: ${message.text()} (${message.location().url})`);
        }
      });
      page.on("requestfailed", (request) => {
        const reason = request.failure()?.errorText ?? "unknown";
        // Polls cut short by a navigation or reload are not failures.
        if (!reason.includes("ERR_ABORTED")) {
          problems.push(`request failed: ${request.method()} ${request.url()}: ${reason}`);
        }
      });
      const buyer = { page, problems };
      buyers.push(buyer);
      return buyer;
    });
    for (const context of contexts) {
      await context.close();
    }
    const unexpected = buyers
      .flatMap((b) => b.problems)
      .filter((problem) => !allowed.some((pattern) => pattern.test(problem)));
    expect(unexpected, "console errors, page errors or failed requests").toEqual([]);
  },
});

export { expect };
