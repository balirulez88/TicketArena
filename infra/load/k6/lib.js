// Shared helpers of the k6 scenarios (ticket 39, docs/operations/load-tests.md). Plain k6
// JavaScript, outside the TypeScript workspaces and the vitest gate (ADR 0010).
import http from "k6/http";
import { Counter } from "k6/metrics";

export const BASE_URL = __ENV.BASE_URL || "http://entry:80";

// Only a 5xx or a transport failure is an HTTP failure; 4xx answers are refusals the scenarios
// count by their domain code.
http.setResponseCallback(http.expectedStatuses({ min: 200, max: 499 }));

/**
 * A buyer's cookies, kept by hand: the app sets them `Secure`, and k6's jar (Go's) never sends a
 * Secure cookie over the plain http of the Compose network.
 */
export function newBuyer() {
  return { cookies: {} };
}

function cookieHeader(buyer) {
  return Object.entries(buyer.cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

function remember(buyer, response) {
  for (const [name, values] of Object.entries(response.cookies)) {
    const last = values[values.length - 1];
    if (last !== undefined) {
      buyer.cookies[name] = last.value;
    }
  }
}

/**
 * The outcome of one tRPC call: `data` on success, otherwise the tRPC error's `code` and the
 * domain code the app exposes (`SEAT_UNAVAILABLE`, `BOOKING_BUSY`, ...). `status` 0 is a transport
 * failure (timeout, reset).
 */
function outcome(response) {
  let body = null;
  try {
    body = response.json();
  } catch {
    // Not JSON (a proxy error page, a reset): classified by the status alone.
  }
  if (response.status === 200 && body !== null && body.result !== undefined) {
    return { status: 200, data: body.result.data.json };
  }
  const data = body?.error?.json?.data ?? {};
  return {
    status: response.status,
    code: data.code,
    domainCode: data.domainCode,
    // k6's own code for a transport failure (status 0): 1211 dial timeout, 1050 request timeout...
    errorCode: response.error_code,
  };
}

const params = (buyer, name) => ({
  headers: { "content-type": "application/json", cookie: cookieHeader(buyer) },
  tags: { name },
  timeout: "60s",
});

export function mutation(buyer, path, input) {
  const response = http.post(
    `${BASE_URL}/api/trpc/${path}`,
    JSON.stringify({ json: input }),
    params(buyer, path),
  );
  remember(buyer, response);
  return { ...outcome(response), duration: response.timings.duration };
}

export function query(buyer, path, input) {
  const encoded = encodeURIComponent(JSON.stringify({ json: input }));
  const response = http.get(`${BASE_URL}/api/trpc/${path}?input=${encoded}`, params(buyer, path));
  remember(buyer, response);
  return { ...outcome(response), duration: response.timings.duration };
}

/**
 * The error-kind counters every scenario reports; create them in the init context. A 5xx is
 * counted in total and by its tRPC code (`INTERNAL_SERVER_ERROR` 500, `SERVICE_UNAVAILABLE` 503
 * when Redis calls time out, ...), or as `http_5xx_untyped` when the body is no tRPC error (a 502
 * or 504 of the entry). A transport failure is counted in total and by k6's error code.
 */
export function errorCounters() {
  return {
    server: new Counter("http_5xx"),
    transport: new Counter("transport_errors"),
    transportKinds: {
      1050: new Counter("transport_request_timeout"),
      1211: new Counter("transport_dial_timeout"),
      1212: new Counter("transport_connection_refused"),
      1220: new Counter("transport_connection_reset"),
    },
    transportOther: new Counter("transport_other"),
    internal: new Counter("http_5xx_internal_server_error"),
    unavailable: new Counter("http_5xx_service_unavailable"),
    otherTyped: new Counter("http_5xx_other_trpc_code"),
    untyped: new Counter("http_5xx_untyped"),
  };
}

const FIVE_XX_BY_CODE = {
  INTERNAL_SERVER_ERROR: "internal",
  SERVICE_UNAVAILABLE: "unavailable",
};

/** Counts a response into the error-kind counters (`errorCounters`). */
export function countErrors(result, counters) {
  if (result.status === 0) {
    counters.transport.add(1);
    (counters.transportKinds[result.errorCode] ?? counters.transportOther).add(1);
  } else if (result.status >= 500) {
    counters.server.add(1);
    const kind = result.code === undefined ? "untyped" : FIVE_XX_BY_CODE[result.code];
    counters[kind ?? "otherTyped"].add(1);
  }
}

export const SUMMARY_TREND_STATS = ["min", "med", "p(95)", "p(99)", "max", "avg", "count"];

/** The compact result record committed under docs/operations/load-test-results. */
export function compactSummary(data, extra) {
  const metrics = {};
  for (const [name, metric] of Object.entries(data.metrics)) {
    metrics[name] = metric.values;
  }
  return JSON.stringify(
    {
      k6: "grafana/k6:2.4.0",
      startedAt: extra.startedAt,
      scenario: extra.scenario,
      options: extra.options,
      durationMs: data.state.testRunDurationMs,
      metrics,
    },
    null,
    2,
  );
}
