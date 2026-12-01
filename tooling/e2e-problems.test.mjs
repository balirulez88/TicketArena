import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeProblems } from "../apps/e2e/tests/problems.ts";

const ORIGIN = "http://localhost:3100";
const expired = { path: "/api/trpc/booking.placeOrder", status: 412, domainCode: "HOLD_EXPIRED" };
const expiredBody = '[{"error":{"json":{"data":{"domainCode":"HOLD_EXPIRED","httpStatus":412}}}}]';

/** The response and the browser's console line for one failed request. */
function failed(path, status, body = "{}") {
  return [
    {
      kind: "http",
      text: `HTTP ${status}: POST ${ORIGIN}${path}`,
      url: `${ORIGIN}${path}?batch=1`,
      status,
      body,
    },
    {
      kind: "console",
      text: `console error: Failed to load resource: the server responded with a status of ${status} ()`,
      url: `${ORIGIN}${path}?batch=1`,
    },
  ];
}

test("accepts the expected refusal: its endpoint, its status and its business error", () => {
  const verdict = judgeProblems(failed(expired.path, 412, expiredBody), [expired]);
  assert.deepEqual(verdict, { unexpected: [], unmet: [] });
});

test("an unrelated 404 or 500 fails the test even while a refusal is expected", () => {
  for (const [path, status] of [
    ["/api/trpc/events.list", 404],
    ["/api/trpc/booking.placeOrder", 500],
    ["/_next/static/chunk.js", 404],
  ]) {
    const verdict = judgeProblems(
      [...failed(expired.path, 412, expiredBody), ...failed(path, status)],
      [expired],
    );
    assert.equal(verdict.unexpected.length, 2, `${status} ${path}`);
    assert.deepEqual(verdict.unmet, []);
  }
});

test("the expected status with another business error is not the expected refusal", () => {
  const other = '[{"error":{"json":{"data":{"domainCode":"HOLD_NOT_ACTIVE"}}}}]';
  const verdict = judgeProblems(failed(expired.path, 412, other), [expired]);
  assert.equal(verdict.unexpected.length, 1);
  assert.match(verdict.unexpected[0] ?? "", /HTTP 412/);
});

test("an expected refusal that never happened is reported", () => {
  assert.deepEqual(judgeProblems([], [expired]), {
    unexpected: [],
    unmet: ["HTTP 412 HOLD_EXPIRED from /api/trpc/booking.placeOrder"],
  });
});

test("page errors and failed requests are never expected", () => {
  const verdict = judgeProblems(
    [
      { kind: "page", text: "page error: boom" },
      { kind: "requestfailed", text: "request failed: GET x", url: `${ORIGIN}${expired.path}` },
    ],
    [expired],
  );
  assert.equal(verdict.unexpected.length, 2);
});
