import { defineConfig, devices } from "@playwright/test";

// Started through run.mjs, which prepares the run's own database, services, ports and the
// environment both servers read; without it there is nothing isolated to test against.
function runSetting(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} is not set; run the suite through \`pnpm verify:e2e\``);
  }
  return value;
}

const webPort = runSetting("E2E_WEB_PORT");
const workerPort = runSetting("E2E_WORKER_PORT");
const isCi = process.env["CI"] !== undefined;

export default defineConfig({
  testDir: "tests",
  // One shared catalog and one worker: tests run one at a time, in file order.
  workers: 1,
  fullyParallel: false,
  forbidOnly: isCi,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  outputDir: "test-results",
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
  use: {
    baseURL: `http://localhost:${webPort}`,
    ...devices["Desktop Chrome"],
    viewport: { width: 1280, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: [
    {
      name: "web",
      command: "pnpm --filter @ticketarena/web start",
      cwd: "../..",
      env: { PORT: webPort },
      url: `http://localhost:${webPort}/events`,
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: "ignore",
    },
    {
      name: "worker",
      command: "pnpm --filter @ticketarena/worker start",
      cwd: "../..",
      env: { PORT: workerPort },
      url: `http://localhost:${workerPort}/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: "ignore",
    },
  ],
});
