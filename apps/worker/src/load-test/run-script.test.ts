import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Proves infra/load/run.sh's exit status (ticket 39, PR #23 review): the real script runs with
// `docker` and `sleep` replaced on PATH, so k6's exit status and the stores' report are whatever
// a case sets, and the real `loadtest verdict` judges them. No Docker is needed.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const runScript = path.join(repoRoot, "infra/load/run.sh");

/** Git Bash on Windows (the `bash` on PATH there is WSL's); any bash elsewhere. */
function bashPath(): string {
  if (process.platform !== "win32") {
    return "bash";
  }
  const gitCore = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  return path.resolve(gitCore, "../../../bin/bash.exe");
}

// Answers the compose subcommands run.sh uses; every call is logged so a case can see the order.
const DOCKER_STUB = `#!/usr/bin/env bash
echo "$*" >>"$STUB_DIR/calls.log"
[ "$1" = "stats" ] && { echo "stats"; exit 0; }
shift 3 # compose -f <file>
case "$1" in
  up) exit "\${STUB_UP_STATUS:-0}" ;;
  down) exit 0 ;;
  exec)
    case " $* " in
      *" /proc/net/netstat "*)
        # --index N <service>: the replica a case can take away with STUB_NETSTAT_DOWN.
        if [ "$4 $5" = "\${STUB_NETSTAT_DOWN:-none}" ]; then
          echo "service $5 is not running" >&2
          exit 1
        fi
        printf 'TcpExt: ListenOverflows ListenDrops SyncookiesSent\\nTcpExt: 0 0 3\\n' ;;
      *) echo '"sync_always": true' ;;
    esac ;;
  logs) cat "$STUB_DIR/logs.txt" ;;
  run)
    case " $* " in
      *" loadtest fixture "*) cat "$STUB_DIR/fixture.json" ;;
      *" loadtest "*) cat "$STUB_DIR/report.json" ;;
      *" k6 run "*) exit "\${STUB_K6_STATUS:-0}" ;;
    esac ;;
esac
`;

const FIXTURE = {
  stormEventId: "0b9f4f0e-8c43-4c43-9a8e-3f1f4b8f8f01",
  hotSeatEventId: "0b9f4f0e-8c43-4c43-9a8e-3f1f4b8f8f02",
  hotSeatSeatIds: ["seat-1", "seat-2"],
};

const stormReport = (maxInAnySecond: number) => ({
  admitRate: 10,
  admissions: 500,
  ticks: 50,
  maxPerTick: 10,
  maxInAnySecond,
  meanPerSecond: 9.9,
  withinAdmitRate: maxInAnySecond <= 10,
  minTickGapMs: 1_000,
  maxBucketExcess: 0,
  withinTokenBucket: true,
});

const hotSeatReport = (oversold: boolean) => ({
  oversell: {
    seats: 10,
    soldSeats: 2,
    confirmedOrders: 2,
    seatsInSeveralLiveOrders: oversold ? ["seat-1"] : [],
    soldSeatsWithoutOneConfirmedOrder: [],
    oversold,
  },
  relay: {},
});

let stubDir: string;
let resultsDir: string;

beforeEach(() => {
  stubDir = mkdtempSync(path.join(tmpdir(), "load-run-stub-"));
  resultsDir = mkdtempSync(path.join(tmpdir(), "load-run-results-"));
  for (const [name, body] of [
    ["docker", DOCKER_STUB],
    ["sleep", "#!/usr/bin/env bash\nexit 0\n"],
  ] as const) {
    writeFileSync(path.join(stubDir, name), body, { mode: 0o755 });
    chmodSync(path.join(stubDir, name), 0o755);
  }
  writeFileSync(path.join(stubDir, "fixture.json"), JSON.stringify(FIXTURE));
  writeFileSync(path.join(stubDir, "logs.txt"), "");
});

afterEach(() => {
  rmSync(stubDir, { recursive: true, force: true });
  rmSync(resultsDir, { recursive: true, force: true });
});

/** Bash reads a backslash in a path as an escape (in globs too), so hand it forward slashes. */
const forBash = (file: string) => file.replaceAll("\\", "/");

// The stubs go first on PATH from inside bash: Git Bash's launcher puts its own /usr/bin (with a
// real `sleep`) in front of whatever PATH it was given. cygpath exists only there.
const WITH_STUBS_FIRST = [
  "-c",
  'stubs="$1"; shift; if command -v cygpath >/dev/null; then stubs="$(cygpath -u "$stubs")"; fi; PATH="$stubs:$PATH" exec bash "$@"',
  "with-stubs",
];

interface Run {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly calls: string[];
  readonly files: string[];
}

function run(args: string[], report: unknown, env: Record<string, string> = {}): Run {
  writeFileSync(path.join(stubDir, "report.json"), JSON.stringify(report));
  const result = spawnSync(bashPath(), [...WITH_STUBS_FIRST, stubDir, runScript, ...args], {
    encoding: "utf8",
    // A real `sleep` or `docker` reached by mistake would hang the case, not pass it.
    timeout: 30_000,
    env: {
      ...process.env,
      ...env,
      STUB_DIR: forBash(stubDir),
      LOAD_TEST_RESULTS: forBash(resultsDir),
    },
  });
  const log = path.join(stubDir, "calls.log");
  const calls = readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.replace(/^compose -f \S+ /, ""));
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    calls,
    files: readdirSync(resultsDir),
  };
}

function verdictOf(files: string[]): unknown {
  const file = files.find((name) => name.endsWith(".verdict.json"));
  return file === undefined
    ? undefined
    : JSON.parse(readFileSync(path.join(resultsDir, file), "utf8"));
}

describe("infra/load/run.sh exit status", { timeout: 60_000 }, () => {
  it("exits 0 when k6 passed and the storm's admissions stayed within admitRate", () => {
    const result = run(["queue-storm"], stormReport(10));
    expect(result.status, result.stderr).toBe(0);
    expect(verdictOf(result.files)).toEqual({
      scenario: "queue-storm",
      passed: true,
      failures: [],
    });
    // The diagnostics and the verdict run once, after k6 and the report (PR #24 review: a copy of
    // the block after "load test passed" ran them all a second time).
    const netstatReads = result.calls.filter((call) => call.includes("/proc/net/netstat"));
    expect(netstatReads).toHaveLength(1 + 6);
    expect(result.calls.filter((call) => call.startsWith("logs "))).toHaveLength(1);
    expect(result.stdout.split('"scenario"')).toHaveLength(2);
    expect(result.stdout.trimEnd().split("\n").at(-1)).toBe("load test passed: queue-storm");
    expect(result.stdout.split("load test passed")).toHaveLength(2);
  });

  it("exits 1 on a failed k6 threshold, still writing every artifact and removing the stack", () => {
    const result = run(["queue-storm"], stormReport(10), { STUB_K6_STATUS: "99" });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/load test FAILED: queue-storm/);
    const suffixes = result.files.map((name) => name.slice(name.indexOf(".")));
    expect(suffixes.sort()).toEqual([
      ".fixture.json",
      ".log-summary.txt",
      ".nats.txt",
      ".netstat.txt",
      ".report.json",
      ".stats.txt",
      ".verdict.json",
    ]);
    expect(result.calls.at(-1)).toMatch(/^down --volumes/);
  });

  it("writes the storm's log summary: errors by cause and path, the entry's errors, event-loop delay", () => {
    const procedureFailed = (path: string, message: string) =>
      JSON.stringify({
        level: 50,
        name: "web",
        path,
        err: { type: "TRPCError", message },
        msg: "tRPC procedure failed",
      });
    const delay = (maxMs: number) =>
      JSON.stringify({
        level: 30,
        name: "event-loop",
        msg: "event loop delay",
        p99Ms: maxMs - 100,
        maxMs,
      });
    const unavailable = `The waiting room is unavailable right now; try again shortly: Redis is unavailable: command timed out after 1000 ms`;
    writeFileSync(
      path.join(stubDir, "logs.txt"),
      [
        procedureFailed("queue.status", unavailable),
        procedureFailed("queue.status", unavailable),
        procedureFailed("queue.join", "timeout exceeded when trying to connect"),
        `172.18.0.9:41234 [29/Nov/2026:10:00:00.123] entry web/web3 0/50001/-1/-1/50001 503 217 - - sQ-- 3000/3000/2900/32/0 0/2868 "GET /api/trpc/queue.status?input=%7B%7D HTTP/1.1"`,
        "[WARNING]  (8) : Server web/web3 is going DOWN for maintenance.",
        delay(40),
        delay(1_600),
        "",
      ].join("\n"),
    );

    const result = run(["queue-storm"], stormReport(10));

    expect(result.status, result.stderr).toBe(0);
    const summary = result.files.find((name) => name.endsWith(".log-summary.txt")) ?? "";
    expect(readFileSync(path.join(resultsDir, summary), "utf8").split("\n")).toEqual([
      "event loop delay: 2 samples, worst p99 1500 ms, worst max 1600 ms, 1 samples with max over 1000 ms",
      `2\terror | tRPC procedure failed | queue.status | ${unavailable}`,
      "1\terror | tRPC procedure failed | queue.join | timeout exceeded when trying to connect",
      "1\thaproxy | 503 sQ-- | GET /api/trpc/queue.status",
      "1\thaproxy warning | Server web/web3 is going DOWN for maintenance.",
      "",
    ]);
    expect(result.calls).toContain("logs --no-log-prefix web worker entry");
  });

  it("exits 1 when the storm admitted more in one second than admitRate, though k6 passed", () => {
    const result = run(["queue-storm"], stormReport(19));
    expect(result.status).toBe(1);
    expect(verdictOf(result.files)).toMatchObject({ passed: false });
  });

  it("exits 0 for a hot seat without oversell, and 1 for one whose database shows oversell", () => {
    expect(run(["hot-seat", "always"], hotSeatReport(false)).status).toBe(0);
    const oversold = run(["hot-seat", "default"], hotSeatReport(true));
    expect(oversold.status).toBe(1);
    expect(verdictOf(oversold.files.filter((name) => name.includes("sync-default")))).toMatchObject(
      {
        passed: false,
        failures: [expect.stringMatching(/^oversell: 1 seats on several live orders/)],
      },
    );
  });

  it("writes the entry's and every web process's TCP counters", () => {
    const result = run(["queue-storm"], stormReport(10));
    expect(result.status, result.stderr).toBe(0);
    const netstat = result.files.find((name) => name.endsWith(".netstat.txt")) ?? "";
    const lines = readFileSync(path.join(resultsDir, netstat), "utf8").trim().split("\n");
    expect(lines).toEqual(
      ["entry:1", ...Array.from({ length: 6 }, (_, index) => `web:${index + 1}`)].flatMap(
        (target) => [`${target} ListenOverflows=0`, `${target} ListenDrops=0`],
      ),
    );
  });

  it("names a web process that is gone in the TCP counters, and still writes the log summary and the verdict", () => {
    const result = run(["queue-storm"], stormReport(10), { STUB_NETSTAT_DOWN: "3 web" });
    expect(result.status, result.stderr).toBe(0);
    const netstat = result.files.find((name) => name.endsWith(".netstat.txt")) ?? "";
    const text = readFileSync(path.join(resultsDir, netstat), "utf8");
    expect(text).toMatch(/^web:3 unavailable: exec exited 1: service web is not running$/m);
    expect(text).toMatch(/^web:4 ListenDrops=0$/m);
    expect(result.files.some((name) => name.endsWith(".log-summary.txt"))).toBe(true);
    expect(verdictOf(result.files)).toMatchObject({ passed: true });
  });

  it("sends the hot seat's k6 straight to the one web process, and the storm's through the entry", () => {
    const k6Calls = (calls: string[]) => calls.filter((call) => call.includes(" k6 run "));
    const hotSeat = run(["hot-seat"], hotSeatReport(false));
    expect(k6Calls(hotSeat.calls)).toEqual([
      expect.stringContaining("-e BASE_URL=http://web:3000"),
    ]);
    const storm = run(["queue-storm"], stormReport(10));
    // The call log is shared by both runs of this case.
    expect(k6Calls(storm.calls.slice(hotSeat.calls.length)).join("\n")).not.toContain("BASE_URL");
  });

  it("removes a stack whose start failed", () => {
    const result = run(["hot-seat"], hotSeatReport(false), { STUB_UP_STATUS: "1" });
    expect(result.status).not.toBe(0);
    expect(result.calls.map((call) => call.split(" ")[0])).toEqual(["down", "up", "down"]);
  });

  it("never overwrites an earlier run's results", () => {
    run(["hot-seat"], hotSeatReport(false));
    const second = run(["hot-seat"], hotSeatReport(false));
    expect(second.files.filter((name) => name.endsWith(".verdict.json"))).toHaveLength(2);
  });
});
