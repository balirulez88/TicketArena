// Summarises a load-test run's logs from stdin (`docker compose logs --no-log-prefix web worker
// entry`), so a run's 5xx and transport errors can be traced to their cause without committing the
// whole log. Load-test tooling only. Three kinds of line:
// - pino JSON warnings and errors (web, worker): counted by level, message, tRPC path and error
//   message (pino's serializer appends each cause's message), most frequent first;
// - the web processes' event-loop delay samples (`web-preload.mjs`, one per process every 5 s):
//   one line with the worst p99 and max, and how many samples passed the 1 s Redis command
//   timeout, past which a queue call fails as SERVICE_UNAVAILABLE however fast Redis answered;
// - HAProxy lines (the `entry` in front of the web processes, which logs only abnormal requests):
//   counted by HTTP status, termination state (`sQ--`: timed out in the queue, `sH--`: no response
//   header in time, `CD--`: the client went away...) and request path, without the times,
//   addresses and query strings that would split them; its own warnings and alerts by message.
import { createInterface } from "node:readline";

const LEVELS = { 40: "warn", 50: "error", 60: "fatal" };
// Ids (seats, holds, sessions) would split one cause into thousands of keys.
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
// client [date] frontend backend/server timers status bytes cookies termination conns queues "request"
const HAPROXY_REQUEST =
  /^\S+:\d+ \[[^\]]+\] \S+ \S+ \S+ (-?\d+) \S+ \S+ \S+ (\S{4}) \S+ \S+ "(\S+) ([^?" ]*)/;
const HAPROXY_MESSAGE = /^\[(WARNING|ALERT)\] +\(\d+\) : (.*)$/;
// The web app's Redis command timeout (REDIS_COMMAND_TIMEOUT_MS, default 1,000 ms).
const COMMAND_TIMEOUT_MS = 1_000;

const counts = new Map();
const delay = { samples: 0, worstP99: 0, worstMax: 0, overTimeout: 0 };

const count = (key) => counts.set(key, (counts.get(key) ?? 0) + 1);

function onJson(entry) {
  if (entry.msg === "event loop delay") {
    delay.samples += 1;
    delay.worstP99 = Math.max(delay.worstP99, entry.p99Ms ?? 0);
    delay.worstMax = Math.max(delay.worstMax, entry.maxMs ?? 0);
    if ((entry.maxMs ?? 0) > COMMAND_TIMEOUT_MS) {
      delay.overTimeout += 1;
    }
    return;
  }
  const level = LEVELS[entry.level];
  if (level === undefined) {
    return;
  }
  const error = entry.err?.message ?? (typeof entry.err === "string" ? entry.err : "");
  const cause = String(error).replace(UUID, "<id>").slice(0, 200);
  const path = typeof entry.path === "string" ? ` | ${entry.path}` : "";
  count(`${level} | ${entry.msg ?? ""}${path} | ${cause}`);
}

for await (const line of createInterface({ input: process.stdin })) {
  const request = HAPROXY_REQUEST.exec(line);
  if (request !== null) {
    const [, status, termination, method, path] = request;
    count(`haproxy | ${status} ${termination} | ${method} ${path}`);
    continue;
  }
  const message = HAPROXY_MESSAGE.exec(line);
  if (message !== null) {
    count(`haproxy ${message[1].toLowerCase()} | ${message[2].trim()}`);
    continue;
  }
  try {
    onJson(JSON.parse(line.slice(line.indexOf("{"))));
  } catch {
    // Neither JSON nor an HAProxy line (startup banners, notices): not a cause.
  }
}

const lines = [];
if (delay.samples > 0) {
  lines.push(
    `event loop delay: ${delay.samples} samples, worst p99 ${delay.worstP99} ms, worst max ${delay.worstMax} ms, ${delay.overTimeout} samples with max over ${COMMAND_TIMEOUT_MS} ms`,
  );
}
const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
lines.push(...sorted.map(([key, n]) => `${n}\t${key}`));
process.stdout.write(`${lines.join("\n")}\n`);
