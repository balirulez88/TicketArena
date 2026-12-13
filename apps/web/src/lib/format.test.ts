import { describe, expect, test } from "vitest";
import { formatDateTime, formatEventStart, formatPrice } from "./format";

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

describe("formatEventStart", () => {
  // One instant, two venues: the time shown is the venue's, whatever the server or browser zone.
  const STARTS = new Date("2027-03-15T19:00:00.000Z");
  const LONDON = "Europe/London";

  test("in English, the venue's local time with its zone", () => {
    expect(formatEventStart(STARTS, "en", BUDAPEST)).toBe("Mar 15, 2027, 8:00 PM GMT+1");
    expect(formatEventStart(STARTS, "en", LONDON)).toBe("Mar 15, 2027, 7:00 PM GMT");
  });

  test("in Hungarian, the venue's local time with its zone", () => {
    expect(formatEventStart(STARTS, "hu", BUDAPEST)).toBe("2027. márc. 15. 20:00 CET");
    expect(formatEventStart(STARTS, "hu", LONDON)).toBe("2027. márc. 15. 19:00 GMT");
  });

  test("the zone follows daylight saving time at the event's date", () => {
    const summer = new Date("2027-07-15T19:00:00.000Z");
    expect(formatEventStart(summer, "hu", BUDAPEST)).toBe("2027. júl. 15. 21:00 CEST");
    expect(formatEventStart(summer, "en", LONDON)).toBe("Jul 15, 2027, 8:00 PM GMT+1");
  });

  test("the calendar date is the venue's: late evening in New York is already tomorrow in Budapest", () => {
    const evening = new Date("2027-03-16T03:30:00.000Z");
    expect(formatEventStart(evening, "en", "America/New_York")).toBe("Mar 15, 2027, 11:30 PM EDT");
    expect(formatEventStart(evening, "en", BUDAPEST)).toBe("Mar 16, 2027, 4:30 AM GMT+1");
  });
});
