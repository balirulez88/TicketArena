import { describe, expect, it } from "vitest";
import { loadTestVerdict } from "./verdict.js";

const storm = (maxInAnySecond: number) => ({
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

const hotSeat = (
  seatsInSeveralLiveOrders: string[],
  soldSeatsWithoutOneConfirmedOrder: string[],
) => ({
  oversell: {
    seats: 10,
    soldSeats: 3,
    confirmedOrders: 3,
    seatsInSeveralLiveOrders,
    soldSeatsWithoutOneConfirmedOrder,
    oversold: seatsInSeveralLiveOrders.length > 0 || soldSeatsWithoutOneConfirmedOrder.length > 0,
  },
  relay: {},
});

describe("loadTestVerdict", () => {
  it("passes a storm whose k6 thresholds held and whose admissions stayed within admitRate", () => {
    expect(loadTestVerdict("queue-storm", 0, storm(10))).toEqual({
      scenario: "queue-storm",
      passed: true,
      failures: [],
    });
  });

  it("fails a storm whose k6 thresholds failed, naming the threshold exit", () => {
    const verdict = loadTestVerdict("queue-storm", 99, storm(10));
    expect(verdict.passed).toBe(false);
    expect(verdict.failures).toEqual([expect.stringMatching(/threshold failed \(exit 99\)/)]);
  });

  it("fails a storm with more admissions in one second than admitRate, naming both", () => {
    const verdict = loadTestVerdict("queue-storm", 0, storm(19));
    expect(verdict.passed).toBe(false);
    expect(verdict.failures).toEqual([
      "admissions: 19 in one second exceed admitRate 10 (of 500 admissions in the run's admission log)",
    ]);
  });

  it("reports every failed storm criterion, not only the first", () => {
    expect(loadTestVerdict("queue-storm", 99, storm(19)).failures).toHaveLength(2);
  });

  it("passes a hot seat without oversell", () => {
    expect(loadTestVerdict("hot-seat", 0, hotSeat([], []))).toEqual({
      scenario: "hot-seat",
      passed: true,
      failures: [],
    });
  });

  it("fails a hot seat whose final database state shows oversell", () => {
    const verdict = loadTestVerdict("hot-seat", 0, hotSeat(["seat-1"], ["seat-1", "seat-2"]));
    expect(verdict.passed).toBe(false);
    expect(verdict.failures).toEqual([
      "oversell: 1 seats on several live orders, 2 sold seats without exactly one confirmed order",
    ]);
  });

  it("fails a run whose k6 did not complete, whatever the stores say", () => {
    expect(loadTestVerdict("hot-seat", 107, hotSeat([], [])).failures).toEqual([
      "k6: exited with 107; the run did not complete",
    ]);
  });

  it("refuses a report of the wrong shape, naming the missing field", () => {
    expect(() => loadTestVerdict("hot-seat", 0, storm(10))).toThrow(
      /hot-seat report[\s\S]*oversell/,
    );
    expect(() => loadTestVerdict("queue-storm", 0, {})).toThrow(/withinAdmitRate/);
  });
});
