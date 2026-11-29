import type { PrismaClient } from "@ticketarena/db";
import { queueKeys } from "@ticketarena/waiting-room";

// What a k6 run is judged by afterwards (ticket 39, docs/operations/load-tests.md): read from the
// stores the system itself wrote, so a load generator that miscounts cannot make a run pass.

const SECOND_MS = 1_000;

export interface Summary {
  readonly count: number;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly p99: number | null;
  readonly max: number | null;
}

/** Nearest-rank percentiles: every reported value is one that was actually measured. */
export function summarize(values: readonly number[]): Summary {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (percent: number) => sorted[Math.ceil((percent / 100) * sorted.length) - 1] ?? null;
  return {
    count: sorted.length,
    p50: rank(50),
    p95: rank(95),
    p99: rank(99),
    max: sorted.at(-1) ?? null,
  };
}

/** The most timestamps that fall inside any window `[t, t + windowMs)`. */
function maxInWindow(timestamps: readonly number[], windowMs: number): number {
  const sorted = [...timestamps].sort((a, b) => a - b);
  let max = 0;
  let start = 0;
  for (let end = 0; end < sorted.length; end += 1) {
    const last = sorted[end] ?? 0;
    while ((sorted[start] ?? 0) <= last - windowMs) {
      start += 1;
    }
    max = Math.max(max, end - start + 1);
  }
  return max;
}

function spanMs(timestamps: readonly number[]): number {
  return timestamps.length === 0 ? 0 : Math.max(...timestamps) - Math.min(...timestamps);
}

export interface AdmissionReport {
  readonly admitRate: number;
  readonly admissions: number;
  /** Distinct admission instants: each ticker pass stamps its admissions with one `now`. */
  readonly ticks: number;
  readonly maxPerTick: number;
  /** The criterion's measure: the most admissions inside any one-second window. */
  readonly maxInAnySecond: number;
  /** Admissions over `[first, last + 1 s)`: the last tick, too, stands for a second of refill. */
  readonly meanPerSecond: number;
  readonly withinAdmitRate: boolean;
  /** Shortest time between two ticks; under a second, two ticks share a one-second window. */
  readonly minTickGapMs: number | null;
  /**
   * The token bucket's own bound (ADR 0008: burst `admitRate`, refill `admitRate` per second):
   * the most that the admissions of any run of consecutive ticks exceed
   * `admitRate + admitRate * (last - first) / 1 s`; 0 or less means the bucket held.
   */
  readonly maxBucketExcess: number;
  readonly withinTokenBucket: boolean;
}

interface Tick {
  readonly at: number;
  readonly admitted: number;
}

/** The largest excess over the bucket bound across every run of consecutive ticks. */
function bucketExcess(ticks: readonly Tick[], admitRate: number): number {
  let max = Number.NEGATIVE_INFINITY;
  for (let first = 0; first < ticks.length; first += 1) {
    let admitted = 0;
    for (let last = first; last < ticks.length; last += 1) {
      admitted += ticks[last]?.admitted ?? 0;
      const elapsed = (ticks[last]?.at ?? 0) - (ticks[first]?.at ?? 0);
      const bound = admitRate + (admitRate * elapsed) / SECOND_MS;
      max = Math.max(max, admitted - bound);
    }
  }
  return ticks.length === 0 ? 0 : max;
}

/** Judges the queue-storm criterion "admissions never exceed `admitRate`" from admission times. */
export function admissionReport(
  admittedAtMs: readonly number[],
  admitRate: number,
): AdmissionReport {
  const perTick = new Map<number, number>();
  for (const at of admittedAtMs) {
    perTick.set(at, (perTick.get(at) ?? 0) + 1);
  }
  const maxInAnySecond = maxInWindow(admittedAtMs, SECOND_MS);
  const span = spanMs(admittedAtMs);
  const ticks = [...perTick.entries()]
    .map(([at, admitted]) => ({ at, admitted }))
    .sort((a, b) => a.at - b.at);
  const gaps = ticks.slice(1).map((tick, index) => tick.at - (ticks[index]?.at ?? 0));
  const maxBucketExcess = bucketExcess(ticks, admitRate);
  return {
    admitRate,
    admissions: admittedAtMs.length,
    ticks: perTick.size,
    maxPerTick: Math.max(0, ...perTick.values()),
    maxInAnySecond,
    meanPerSecond: admittedAtMs.length === 0 ? 0 : admittedAtMs.length / (span / SECOND_MS + 1),
    withinAdmitRate: maxInAnySecond <= admitRate,
    minTickGapMs: gaps.length === 0 ? null : Math.min(...gaps),
    maxBucketExcess,
    withinTokenBucket: maxBucketExcess <= 0,
  };
}

export interface AdmissionSetReader {
  zRangeWithScores(key: string, min: number, max: number): Promise<{ score: number }[]>;
}

export interface Admissions {
  /** When each ticker admission of the event was granted, oldest first, freed ones included. */
  readonly admittedAtMs: readonly number[];
  /** How many of them are still live (in the admitted set) when the report runs. */
  readonly live: number;
}

/**
 * Every ticker admission of the event, from its admission log: the admit script writes each one
 * there as it grants it, scored with `admittedAt`, and keeps it when the slot is later freed (left,
 * released, reaped) for the admission TTL (ADR 0026). So the storm report judges the whole run, not
 * only the admissions still live at the end; `live` says how many of those there are.
 */
export async function readAdmissions(
  redis: AdmissionSetReader,
  prefix: string,
  eventId: string,
): Promise<Admissions> {
  const keys = queueKeys(prefix, eventId);
  const [logged, live] = await Promise.all([
    redis.zRangeWithScores(keys.admissionLog, 0, -1),
    redis.zRangeWithScores(keys.admitted, 0, -1),
  ]);
  return { admittedAtMs: logged.map(({ score }) => score), live: live.length };
}

export interface OversellReport {
  readonly seats: number;
  readonly soldSeats: number;
  readonly confirmedOrders: number;
  /** Seats on more than one order that still claims them (`PENDING_PAYMENT` or `CONFIRMED`). */
  readonly seatsInSeveralLiveOrders: readonly string[];
  /** `SOLD` seats that are not on exactly one `CONFIRMED` order. */
  readonly soldSeatsWithoutOneConfirmedOrder: readonly string[];
  readonly oversold: boolean;
}

/**
 * The hot-seat criterion "zero oversell in the database": no seat is claimed by two live orders,
 * and every sold seat was sold by exactly one confirmed order. Cancelled and expired orders are
 * history: their seats were freed and may have been sold again.
 */
export async function oversellReport(
  prisma: PrismaClient,
  eventId: string,
): Promise<OversellReport> {
  const seats = await prisma.seat.findMany({
    where: { eventId },
    select: { id: true, status: true },
    orderBy: { id: "asc" },
  });
  const lines = await prisma.orderLine.findMany({
    where: {
      seatId: { in: seats.map((seat) => seat.id) },
      order: { status: { in: ["PENDING_PAYMENT", "CONFIRMED"] } },
    },
    select: { seatId: true, orderId: true, order: { select: { status: true } } },
  });
  const live = new Map<string, number>();
  const confirmed = new Map<string, number>();
  for (const line of lines) {
    live.set(line.seatId, (live.get(line.seatId) ?? 0) + 1);
    if (line.order.status === "CONFIRMED") {
      confirmed.set(line.seatId, (confirmed.get(line.seatId) ?? 0) + 1);
    }
  }
  const seatsInSeveralLiveOrders = seats
    .filter((seat) => (live.get(seat.id) ?? 0) > 1)
    .map((seat) => seat.id);
  const soldSeatsWithoutOneConfirmedOrder = seats
    .filter((seat) => seat.status === "SOLD" && confirmed.get(seat.id) !== 1)
    .map((seat) => seat.id);
  const confirmedOrders = new Set(
    lines.filter((line) => line.order.status === "CONFIRMED").map((line) => line.orderId),
  );
  return {
    seats: seats.length,
    soldSeats: seats.filter((seat) => seat.status === "SOLD").length,
    confirmedOrders: confirmedOrders.size,
    seatsInSeveralLiveOrders,
    soldSeatsWithoutOneConfirmedOrder,
    oversold: seatsInSeveralLiveOrders.length > 0 || soldSeatsWithoutOneConfirmedOrder.length > 0,
  };
}

export interface RelayRow {
  readonly createdAtMs: number;
  readonly publishedAtMs: number | null;
}

export interface RelayReport {
  readonly rows: number;
  readonly published: number;
  readonly pending: number;
  /** Outbox commit to `publishedAt`: includes the wait for the relay's next poll. */
  readonly commitToPublishMs: Summary;
  /**
   * Time between consecutive rows of one relay tick: one PubAck round trip (where NATS's
   * `sync_interval` shows) plus marking the row published.
   */
  readonly publishStepMs: Summary;
  readonly ticks: number;
  /** Rows published per second between the first and the last publish. */
  readonly throughputPerSecond: number;
  /** The most rows published inside any one-second window. */
  readonly peakPerSecond: number;
}

/**
 * Relay figures of one outbox from its rows. The relay publishes a tick's rows one after another
 * and then sleeps its poll interval before claiming again, so two publishes less than
 * `pollIntervalMs` apart belong to the same tick and their gap is one row's publish step; a larger
 * gap is a tick boundary (or, rarely, a step slower than the interval, which is then not counted).
 */
export function relayReport(rows: readonly RelayRow[], pollIntervalMs: number): RelayReport {
  const publishedRows = rows.filter(
    (row): row is RelayRow & { publishedAtMs: number } => row.publishedAtMs !== null,
  );
  const publishedAt = publishedRows.map((row) => row.publishedAtMs).sort((a, b) => a - b);
  const steps: number[] = [];
  let ticks = publishedAt.length === 0 ? 0 : 1;
  for (let index = 1; index < publishedAt.length; index += 1) {
    const gap = (publishedAt[index] ?? 0) - (publishedAt[index - 1] ?? 0);
    if (gap < pollIntervalMs) {
      steps.push(gap);
    } else {
      ticks += 1;
    }
  }
  const span = spanMs(publishedAt);
  return {
    rows: rows.length,
    published: publishedAt.length,
    pending: rows.length - publishedAt.length,
    commitToPublishMs: summarize(publishedRows.map((row) => row.publishedAtMs - row.createdAtMs)),
    publishStepMs: summarize(steps),
    ticks,
    throughputPerSecond: span === 0 ? publishedAt.length : publishedAt.length / (span / SECOND_MS),
    peakPerSecond: maxInWindow(publishedAt, SECOND_MS),
  };
}

export interface RelayRows {
  readonly booking: readonly RelayRow[];
  readonly payment: readonly RelayRow[];
  readonly notification: readonly RelayRow[];
}

/** Every service's outbox rows created at or after `since` (one relay drains each, ADR 0009). */
export async function readRelayRows(prisma: PrismaClient, since: Date): Promise<RelayRows> {
  const query = {
    where: { createdAt: { gte: since } },
    select: { createdAt: true, publishedAt: true },
  };
  const toRows = (found: readonly { createdAt: Date; publishedAt: Date | null }[]) =>
    found.map((row) => ({
      createdAtMs: row.createdAt.getTime(),
      publishedAtMs: row.publishedAt?.getTime() ?? null,
    }));
  const [booking, payment, notification] = await Promise.all([
    prisma.outboxEvent.findMany(query),
    prisma.paymentOutboxEvent.findMany(query),
    prisma.notificationOutboxEvent.findMany(query),
  ]);
  return { booking: toRows(booking), payment: toRows(payment), notification: toRows(notification) };
}
