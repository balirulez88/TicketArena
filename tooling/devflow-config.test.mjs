// The devflow config against the limits contract of devflow PR #1 (b26beab, scripts/lib/budget.mjs
// there): per-operation deadlines and counts only. devflow itself refuses an invalid config at run
// start; this catches it at the gate, before a run is attempted.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const config = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", ".devflow", "config.json"), "utf8"),
);
const MAX_MINUTES = Math.floor((2 ** 31 - 1) / 60_000);
const MINUTES = ["commandMinutes", "ciWaitMinutes", "gitMinutes", "ghMinutes"];
const COUNTS = ["maxTickets", "repeatedFailures"];
const REMOVED = ["ticketMinutes", "prepMinutes", "closingMinutes", "maxAgents", "maxFixRounds"];

test("sets only the limits devflow knows, never the removed cumulative budgets", () => {
  for (const key of Object.keys(config.limits ?? {})) {
    assert.ok(!REMOVED.includes(key), `limits.${key} was removed from devflow`);
    assert.ok([...MINUTES, ...COUNTS].includes(key), `limits.${key} is not a devflow limit`);
  }
});

test("gives every deadline a finite, generous value and every count a positive integer", () => {
  const limits = config.limits ?? {};
  for (const key of MINUTES.filter((k) => k in limits)) {
    const value = limits[key];
    assert.ok(Number.isFinite(value) && value >= 0 && value <= MAX_MINUTES, `limits.${key}`);
  }
  for (const key of COUNTS.filter((k) => k in limits)) {
    assert.ok(Number.isInteger(limits[key]) && limits[key] >= 1, `limits.${key}`);
  }
  for (const [name, check] of Object.entries(config.checks ?? {})) {
    const value = check.timeoutMinutes;
    assert.ok(
      value === undefined || (Number.isFinite(value) && value >= 0 && value <= MAX_MINUTES),
      `checks.${name}.timeoutMinutes`,
    );
  }
  // Slow hardware must not fail a productive ticket: the serial gate alone takes about 5 minutes.
  assert.ok((limits.commandMinutes ?? 30) === 0 || (limits.commandMinutes ?? 30) >= 30);
});
