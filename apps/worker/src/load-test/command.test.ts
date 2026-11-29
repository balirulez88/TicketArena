import { describe, expect, it } from "vitest";
import { parseLoadTestCommand } from "./command.js";

const DATABASE_URL = "postgresql://ticketarena:ticketarena@postgres:5432/ticketarena";
const REDIS_URL = "redis://redis:6379";
const EVENT = "0b9f4f0e-8c43-4c43-9a8e-3f1f4b8f8f01";

describe("parseLoadTestCommand", () => {
  it("parses the fixture command with its run id", () => {
    expect(parseLoadTestCommand(["fixture", "--run", "storm-1"], { DATABASE_URL })).toEqual({
      kind: "fixture",
      databaseUrl: DATABASE_URL,
      runId: "storm-1",
    });
  });

  it("parses the storm report with the event and the admit rate the worker ran with", () => {
    expect(
      parseLoadTestCommand(["storm-report", "--event", EVENT, "--admit-rate", "10"], {
        DATABASE_URL,
        REDIS_URL,
      }),
    ).toEqual({ kind: "storm-report", redisUrl: REDIS_URL, eventId: EVENT, admitRate: 10 });
  });

  it("parses the hot-seat report with the event and the run's start", () => {
    expect(
      parseLoadTestCommand(
        ["hot-seat-report", "--event", EVENT, "--since", "2027-05-01T12:00:00.000Z"],
        { DATABASE_URL },
      ),
    ).toEqual({
      kind: "hot-seat-report",
      databaseUrl: DATABASE_URL,
      eventId: EVENT,
      since: new Date("2027-05-01T12:00:00.000Z"),
    });
  });

  it("parses the verdict with its scenario and k6's exit status, needing no store", () => {
    expect(
      parseLoadTestCommand(["verdict", "--scenario", "hot-seat", "--k6-status", "99"], {}),
    ).toEqual({ kind: "verdict", scenario: "hot-seat", k6Status: 99 });
    expect(() =>
      parseLoadTestCommand(["verdict", "--scenario", "storm", "--k6-status", "256"], {}),
    ).toThrow(/scenario[\s\S]*k6-status/);
  });

  it("names every offending field", () => {
    expect(() =>
      parseLoadTestCommand(["storm-report", "--event", "nope", "--admit-rate", "0"], {}),
    ).toThrow(/REDIS_URL[\s\S]*event[\s\S]*admit-rate|REDIS_URL[\s\S]*admit-rate[\s\S]*event/);
    expect(() => parseLoadTestCommand(["fixture", "--run", "x"], {})).toThrow(/DATABASE_URL/);
    expect(() =>
      parseLoadTestCommand(["hot-seat-report", "--event", EVENT, "--since", "yesterday"], {
        DATABASE_URL,
      }),
    ).toThrow(/since/);
  });

  it("refuses an unknown command with the usage", () => {
    expect(() => parseLoadTestCommand(["explode"], { DATABASE_URL })).toThrow(/Usage: loadtest/);
  });
});
