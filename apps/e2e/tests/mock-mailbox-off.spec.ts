import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

// Ticket 87: with MOCK_MAILBOX_ENABLED off, the real mailbox page answers HTTP 404, with or
// without a valid mailbox cookie. The run's web app always has the mailbox on (run.mjs), so this
// starts a second server of the same production build, with the run's settings but the mailbox
// off, and asks it over HTTP: Next.js routing, the proxy and the page's notFound() all take part.

const WEB_DIR = join(import.meta.dirname, "..", "..", "web");
const NEXT_BIN = join(WEB_DIR, "node_modules", "next", "dist", "bin", "next");

function runSetting(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} is not set; run the suite through \`pnpm verify:e2e\``);
  }
  return value;
}

/** A TCP port that is free right now. */
function freePort(): Promise<number> {
  return new Promise((done, failed) => {
    const server = createServer();
    server.once("error", failed);
    server.listen(0, () => {
      const address = server.address();
      server.close(() => done(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

/** Ends the server and anything it started: by parentage on Windows, by process group elsewhere. */
function stop(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) {
    return;
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

let server: ChildProcess | undefined;
let origin = "";
const secret = () => runSetting("MOCK_MAILBOX_SECRET");

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const port = await freePort();
  origin = `http://localhost:${port}`;
  let exited = false;
  server = spawn(process.execPath, [NEXT_BIN, "start", "--port", String(port)], {
    cwd: WEB_DIR,
    // The run's settings, the mailbox switched off; its secret stays as a leftover value.
    env: { ...process.env, PORT: String(port), MOCK_MAILBOX_ENABLED: "false" },
    stdio: ["ignore", "ignore", "inherit"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  server.once("exit", () => {
    exited = true;
  });
  await expect
    .poll(
      async () => {
        if (exited) {
          return "exited before it answered";
        }
        // Ready as run.mjs judges its own web app: any answer below 404.
        const status = (await fetch(`${origin}/events`).catch(() => undefined))?.status ?? 0;
        return status >= 200 && status < 404 ? "ready" : `waiting (HTTP ${status})`;
      },
      { timeout: 90_000, intervals: [500] },
    )
    .toBe("ready");
});

test.afterAll(() => {
  if (server !== undefined) {
    stop(server);
  }
});

test.describe("the mock mailbox switched off", () => {
  for (const locale of ["en", "hu"]) {
    test(`GET /${locale}/mock-mailbox answers 404 without a cookie`, async () => {
      const response = await fetch(`${origin}/${locale}/mock-mailbox`, { redirect: "manual" });

      expect(response.status).toBe(404);
    });

    test(`GET /${locale}/mock-mailbox answers 404 with a valid mailbox cookie`, async () => {
      // The value the unlock form would set for the run's secret.
      const cookie = createHmac("sha256", secret()).update("ta_mock_mailbox_cookie").digest("hex");

      const response = await fetch(`${origin}/${locale}/mock-mailbox`, {
        redirect: "manual",
        headers: { cookie: `ta_mock_mailbox=${cookie}` },
      });

      expect(response.status).toBe(404);
    });
  }

  test("GET /api/mock-mailbox answers 404 with the key", async () => {
    const response = await fetch(`${origin}/api/mock-mailbox`, {
      headers: { "x-mock-mailbox-key": secret() },
    });

    expect(response.status).toBe(404);
  });

  test("the same build serves the page with the mailbox on, so the 404 comes from the switch", async () => {
    const enabled = `http://localhost:${runSetting("E2E_WEB_PORT")}/en/mock-mailbox`;

    expect((await fetch(enabled, { redirect: "manual" })).status).toBe(200);
  });
});
