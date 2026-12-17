import { type ChildProcess, spawn } from "node:child_process";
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

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/**
 * Ends the server and resolves once it has exited. It is not detached, so it stays in Playwright's
 * process tree (Windows) and process group (POSIX) that run.mjs owns: an interrupted run that skips
 * this teardown still ends it with Playwright. That is also why only the child is signalled here,
 * never a group: the group is Playwright's own. `next start` serves from that one process (it
 * starts no children), so the child is the whole server.
 */
async function stop(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const pid = child.pid;
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  const exitsWithin = (ms: number) =>
    Promise.race([exited.then(() => true), sleep(ms).then(() => false)]);
  if (process.platform === "win32") {
    // Console programs ignore a polite taskkill; the tree has to be ended outright.
    await new Promise<void>((done) => {
      const taskkill = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
      });
      taskkill.once("error", () => done());
      taskkill.once("exit", () => done());
    });
  } else {
    child.kill("SIGTERM");
    if (!(await exitsWithin(10_000))) {
      child.kill("SIGKILL");
    }
  }
  if (!(await exitsWithin(10_000))) {
    throw new Error(`the mailbox-off server (pid ${pid}) did not exit`);
  }
}

/**
 * The mailbox cookie as the enabled run server hands it out for the run's secret, taken from its
 * unlock response rather than rebuilt here, so the test does not depend on how the cookie is made.
 */
async function unlockedCookie(): Promise<string> {
  const form = new FormData();
  form.set("key", secret());
  form.set("locale", "en");
  const response = await fetch(
    `http://localhost:${runSetting("E2E_WEB_PORT")}/api/mock-mailbox/unlock`,
    { method: "POST", body: form, redirect: "manual" },
  );
  const cookie = response.headers
    .getSetCookie()
    .map((header) => header.split(";")[0] ?? "")
    .find((pair) => pair.startsWith("ta_mock_mailbox="));
  if (cookie === undefined) {
    throw new Error(`the enabled server's unlock set no mailbox cookie (HTTP ${response.status})`);
  }
  return cookie;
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

test.afterAll(async () => {
  if (server !== undefined) {
    await stop(server);
  }
});

test.describe("the mock mailbox switched off", () => {
  for (const locale of ["en", "hu"]) {
    test(`GET /${locale}/mock-mailbox answers 404 without a cookie`, async () => {
      const response = await fetch(`${origin}/${locale}/mock-mailbox`, { redirect: "manual" });

      expect(response.status).toBe(404);
    });

    test(`GET /${locale}/mock-mailbox answers 404 with a valid mailbox cookie`, async () => {
      const cookie = await unlockedCookie();

      const response = await fetch(`${origin}/${locale}/mock-mailbox`, {
        redirect: "manual",
        headers: { cookie },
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
