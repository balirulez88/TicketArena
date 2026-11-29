// Summarises pino JSON log lines from stdin (`docker compose logs --no-log-prefix web worker`):
// warnings and errors counted by level, message and error message, most frequent first, so a run's
// 5xx can be traced to their cause without committing the whole log. Load-test tooling only.
import { createInterface } from "node:readline";

const LEVELS = { 40: "warn", 50: "error", 60: "fatal" };
// Ids (seats, holds, sessions) would split one cause into thousands of keys.
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const counts = new Map();

for await (const line of createInterface({ input: process.stdin })) {
  let entry;
  try {
    entry = JSON.parse(line.slice(line.indexOf("{")));
  } catch {
    continue;
  }
  const level = LEVELS[entry.level];
  if (level === undefined) {
    continue;
  }
  const error = entry.err?.message ?? (typeof entry.err === "string" ? entry.err : "");
  const cause = String(error).replace(UUID, "<id>").slice(0, 200);
  const key = `${level} | ${entry.msg ?? ""} | ${cause}`;
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
process.stdout.write(`${sorted.map(([key, count]) => `${count}\t${key}`).join("\n")}\n`);
