import { describe, expect, test } from "vitest";
import { formatDateTime, formatPrice } from "./format";

// Intl separates digits from the currency with a no-break space.
const NBSP = " ";
// The visitor's time zone is the environment's; the tests name one so they pass on any machine.
const BUDAPEST = "Europe/Budapest";
const SALE_OPENS = new Date("2027-02-01T10:00:00.000Z");

describe("formatPrice", () => {
  test("in English, as the pages have always shown it", () => {
    expect(formatPrice(9900, "EUR", "en")).toBe("€99.00");
    expect(formatPrice(9900, "EUR")).toBe("€99.00");
  });

  test("in Hungarian, with a decimal comma and the currency after the amount", () => {
    expect(formatPrice(9900, "EUR", "hu")).toBe(`99,00${NBSP}EUR`);
  });

  test("a forint price reads in Ft in Hungarian, with no minor digits", () => {
    expect(formatPrice(1_250_000, "HUF", "hu")).toBe(`1${NBSP}250${NBSP}000${NBSP}Ft`);
  });
});

describe("formatDateTime", () => {
  test("in English, month first with a 12-hour clock", () => {
    expect(formatDateTime(SALE_OPENS, "en", BUDAPEST)).toBe("Feb 1, 2027, 11:00 AM");
  });

  test("in Hungarian, year first with a 24-hour clock", () => {
    expect(formatDateTime(SALE_OPENS, "hu", BUDAPEST)).toBe("2027. febr. 1. 11:00");
  });
});
