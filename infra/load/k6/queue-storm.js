// Queue storm (ticket 39, spec "Load tests"): VUS buyers join one event's waiting room and poll it
// like the event page does (queue.status every 3 s), re-joining now and then as a page refresh
// would. Judged on: no 5xx, no transport errors, a refresh never moves a buyer back, and (from
// Redis' admission log, by `loadtest storm-report`) admissions never exceed the worker's admitRate.

import { sleep } from "k6";
import { Counter, Trend } from "k6/metrics";
import {
  compactSummary,
  countErrors,
  errorCounters,
  mutation,
  newBuyer,
  query,
  SUMMARY_TREND_STATS,
} from "./lib.js";

const EVENT_ID = __ENV.EVENT_ID;
const VUS = Number(__ENV.VUS || 5000);
const RAMP = __ENV.RAMP || "30s";
const HOLD = __ENV.HOLD || "150s";
const POLL_SECONDS = 3;
// Every 4th poll of a queued buyer is a re-join instead: what a reload of the event page sends.
const REFRESH_EVERY = 4;

export const options = {
  scenarios: {
    storm: {
      executor: "ramping-vus",
      startVUs: 0,
      stages: [
        { duration: RAMP, target: VUS },
        { duration: HOLD, target: VUS },
      ],
      gracefulRampDown: "0s",
      gracefulStop: "10s",
    },
  },
  summaryTrendStats: SUMMARY_TREND_STATS,
  thresholds: {
    http_5xx: ["count==0"],
    transport_errors: ["count==0"],
    refresh_position_regressions: ["count==0"],
  },
};

const errors = errorCounters();
const refusals = new Counter("http_4xx");
const joinMs = new Trend("join_ms", true);
const refreshMs = new Trend("refresh_ms", true);
const statusMs = new Trend("status_ms", true);
const refreshChecks = new Counter("refresh_checks");
const refreshRegressions = new Counter("refresh_position_regressions");
const statusRegressions = new Counter("status_position_regressions");
const admittedVus = new Counter("admitted_vus");
const lostPlace = new Counter("not_queued");
const unexpectedJoin = new Counter("unexpected_join_status");

// Per-VU state: one buyer, one session, for the whole run.
const buyer = newBuyer();
let joined = false;
let admitted = false;
let lastPosition = Number.POSITIVE_INFINITY;
let polls = 0;

function record(result, trend) {
  trend.add(result.duration);
  countErrors(result, errors);
  if (result.status >= 400 && result.status < 500) {
    refusals.add(1);
  }
}

function onPosition(position, regressions) {
  if (position > lastPosition) {
    regressions.add(1);
  }
  lastPosition = position;
}

function onAdmitted() {
  if (!admitted) {
    admitted = true;
    admittedVus.add(1);
  }
}

function join() {
  const result = mutation(buyer, "queue.join", { eventId: EVENT_ID });
  record(result, joinMs);
  if (result.status !== 200) {
    return;
  }
  joined = true;
  if (result.data.status === "QUEUED") {
    lastPosition = result.data.position;
    refresh();
  } else {
    unexpectedJoin.add(1);
  }
}

/** A re-join with the same session must keep the buyer's place (ZADD NX, AT-37). */
function refresh() {
  const result = mutation(buyer, "queue.join", { eventId: EVENT_ID });
  record(result, refreshMs);
  if (result.status !== 200) {
    return;
  }
  if (result.data.status === "QUEUED") {
    refreshChecks.add(1);
    onPosition(result.data.position, refreshRegressions);
  } else if (result.data.status === "ADMITTED") {
    onAdmitted();
  }
}

function poll() {
  polls += 1;
  if (!admitted && polls % REFRESH_EVERY === 0) {
    refresh();
    return;
  }
  // An admitted buyer keeps polling too, as the event page does: the poll is its heartbeat. The
  // report counts an admission even when its slot is reaped (the admission log keeps it).
  const result = query(buyer, "queue.status", { eventId: EVENT_ID });
  record(result, statusMs);
  if (result.status !== 200) {
    return;
  }
  if (result.data.status === "QUEUED") {
    onPosition(result.data.position, statusRegressions);
  } else if (result.data.status === "ADMITTED") {
    onAdmitted();
  } else {
    lostPlace.add(1);
  }
}

export default function () {
  if (joined) {
    poll();
  } else {
    join();
  }
  sleep(POLL_SECONDS);
}

export function handleSummary(data) {
  const summary = compactSummary(data, {
    scenario: "queue-storm",
    startedAt: __ENV.STARTED_AT,
    options: { vus: VUS, ramp: RAMP, hold: HOLD, pollSeconds: POLL_SECONDS, eventId: EVENT_ID },
  });
  return { [`/results/${__ENV.RESULT_NAME || "queue-storm"}.k6.json`]: summary, stdout: summary };
}
