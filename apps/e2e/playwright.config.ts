import { defineConfig, devices } from "@playwright/test";

// Started through run.mjs, which prepares the database and the environment both servers read.
const webPort = process.env["E2E_WEB_PORT"] ?? "3100";
const workerPort = process.env["E2E_WORKER_PORT"] ?? "8190";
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
