// Hot seat (ticket 39, spec "Load tests"): VUS buyers fight over the same SEAT_IDS (10 seats) of
// one on-sale event whose queue is closed, so each is admitted at once. For CHURN_SECONDS a buyer
// who wins a seat releases it straight away and races again, which keeps every seat contended and
// the outbox busy (the durability-cost run measures the relay on this traffic); after that a
// winner checks out, so the seats end up sold. Judged on: zero oversell in the database (from
// `loadtest hot-seat-report`), the SEAT_UNAVAILABLE / BOOKING_BUSY split, throughput and p95/p99.

import { sleep } from "k6";
import exec from "k6/execution";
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
const SEAT_IDS = (__ENV.SEAT_IDS || "").split(",").filter((id) => id !== "");
const VUS = Number(__ENV.VUS || 500);
const DURATION = __ENV.DURATION || "60s";
const CHURN_SECONDS = Number(__ENV.CHURN_SECONDS || 40);

export const options = {
  scenarios: {
    hotSeat: { executor: "constant-vus", vus: VUS, duration: DURATION, gracefulStop: "10s" },
  },
  summaryTrendStats: SUMMARY_TREND_STATS,
  // No thresholds: the hot seat is judged on zero oversell in the final database state
  // (`loadtest verdict`); its 5xx are recorded, not judged (ticket 39).
};

const errors = errorCounters();
const holdMs = new Trend("hold_ms", true);
const releaseMs = new Trend("release_ms", true);
const orderMs = new Trend("order_ms", true);
const admitMs = new Trend("admit_ms", true);
const holdRequests = new Counter("hold_requests");
const outcomes = {
  ok: new Counter("hold_ok"),
  SEAT_UNAVAILABLE: new Counter("seat_unavailable"),
  BOOKING_BUSY: new Counter("booking_busy"),
  LIMIT_EXCEEDED: new Counter("limit_exceeded"),
  other: new Counter("hold_other_refusal"),
};
const releases = new Counter("releases");
// A release that failed leaves its seat held until the hold expires (the script never retries
// it), so every failed release is a possible stranded hold: counted on its own so the refusal
// split can be read against the seats that churn could no longer offer. Runs before 2026-11-29
// named this counter `release_failures`.
const releaseFailures = new Counter("possible_stranded_holds");
const orders = new Counter("orders_placed");
const orderFailures = new Counter("order_failures");
const notAdmitted = new Counter("not_admitted");

const buyer = newBuyer();
let admitted = false;
let done = false;

/** Join (admissible at once: the queue is closed), then the poll that hands over the token. */
function admit() {
  const join = mutation(buyer, "queue.join", { eventId: EVENT_ID });
  countErrors(join, errors);
  const status = query(buyer, "queue.status", { eventId: EVENT_ID });
  countErrors(status, errors);
  admitMs.add(join.duration + status.duration);
  if (status.status === 200 && status.data.status === "ADMITTED") {
    admitted = true;
  } else {
    notAdmitted.add(1);
  }
}

function afterWin(holdId) {
  if (exec.instance.currentTestRunDuration < CHURN_SECONDS * 1000) {
    const release = mutation(buyer, "booking.releaseHold", { holdId });
    countErrors(release, errors);
    releaseMs.add(release.duration);
    (release.status === 200 ? releases : releaseFailures).add(1);
    return;
  }
  const order = mutation(buyer, "booking.placeOrder", {
    holdId,
    contact: { email: `hot-seat-${exec.vu.idInTest}@example.com` },
    idempotencyKey: crypto.randomUUID(),
  });
  countErrors(order, errors);
  orderMs.add(order.duration);
  (order.status === 200 ? orders : orderFailures).add(1);
  done = true;
}

function race() {
  const seatId = SEAT_IDS[Math.floor(Math.random() * SEAT_IDS.length)];
  const hold = mutation(buyer, "booking.holdSeats", { eventId: EVENT_ID, seatIds: [seatId] });
  holdRequests.add(1);
  holdMs.add(hold.duration);
  countErrors(hold, errors);
  if (hold.status === 200) {
    outcomes.ok.add(1);
    afterWin(hold.data.id);
    return;
  }
  (outcomes[hold.domainCode] ?? outcomes.other).add(1);
  // A refused buyer looks again shortly, as someone clicking the seat map would.
  sleep(0.2 + Math.random() * 0.3);
}

export default function () {
  if (done) {
    sleep(1);
  } else if (admitted) {
    race();
  } else {
    admit();
  }
}

export function handleSummary(data) {
  const summary = compactSummary(data, {
    scenario: "hot-seat",
    startedAt: __ENV.STARTED_AT,
    options: {
      vus: VUS,
      duration: DURATION,
      churnSeconds: CHURN_SECONDS,
      seats: SEAT_IDS.length,
      eventId: EVENT_ID,
      natsSyncInterval: __ENV.NATS_SYNC_INTERVAL,
    },
  });
  return { [`/results/${__ENV.RESULT_NAME || "hot-seat"}.k6.json`]: summary, stdout: summary };
}
