// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createTRPCClient, httpLink } from "@trpc/client";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Locale } from "@/i18n/routing";
import { TestIntlProvider } from "@/i18n/testing";
import type { AppRouter } from "@/server/routers/_app";
import { TRPCProvider } from "@/trpc/react";
import en from "../../../messages/en.json";
import hu from "../../../messages/hu.json";
import { EventPage } from "./event-page";

const NOW = new Date("2027-03-01T12:00:00.000Z");
const EVENT_ID = "11111111-1111-4111-8111-111111111111";
const HOLD_ID = "77777777-7777-4777-8777-777777777777";
const CORRELATION_ID = "88888888-8888-4888-8888-888888888888";
const SEAT_A1 = "55555555-5555-4555-8555-555555555555";
const SEAT_A2 = "66666666-6666-4666-8666-666666666666";

const event = {
  id: EVENT_ID,
  name: "Arena Night",
  venueName: "Budapest Arena",
  startsAt: new Date("2027-04-01T18:00:00.000Z"),
  category: "CONCERT",
  city: "Budapest",
  timeZone: "Europe/Budapest",
  onSaleAt: new Date("2027-02-01T10:00:00.000Z"),
  queueOpensAt: new Date("2027-02-01T09:30:00.000Z"),
  queueClosesAt: new Date("2027-03-02T12:00:00.000Z"),
  demo: false,
  sections: [
    {
      id: "33333333-3333-4333-8333-333333333333",
      name: "Floor",
      priceMinor: 9900,
      currency: "EUR",
    },
  ],
};

function seatsWith(status: "AVAILABLE" | "HELD") {
  return [
    {
      id: SEAT_A1,
      section: "Floor",
      row: "A",
      number: 1,
      status,
      priceMinor: 9900,
      currency: "EUR",
    },
    {
      id: SEAT_A2,
      section: "Floor",
      row: "A",
      number: 2,
      status,
      priceMinor: 9900,
      currency: "EUR",
    },
  ];
}

type Answer = { readonly data: unknown } | { readonly error: TrpcFailure };
type TrpcFailure = {
  readonly code: string;
  readonly httpStatus: number;
  readonly message: string;
  /** What the server's error formatter adds for a mapped domain error. */
  readonly domainCode?: string;
  readonly seatIds?: readonly string[];
  /** What the error formatter adds for a query above the catalog limit. */
  readonly retryAfterMs?: number;
};

/** The fake API's scripted answers; each test sets what it needs. */
let joinAnswer: Answer;
/** queue.status answers in order; the last one repeats. */
let statusAnswers: Answer[];
let holdAnswer: Answer;
/** booking.releaseHold's answer; `null` releases the held seats. */
let releaseAnswer: Answer | null;
/** booking.activeHold's answer: what the server still holds for this session after a reload. */
let activeHoldAnswer: Answer;
/** While set, booking.activeHold answers only once it resolves: a slow restore read. */
let activeHoldDelay: Promise<void> | null;
let seatsHeld = false;
/** seats.map's refusal; `null` answers with the seats. */
let seatsRefusal: TrpcFailure | null;
/** While set, seats.map's answer, already decided, arrives only once it resolves. */
let seatsDelay: Promise<void> | null;
let calls: { procedure: string; input: unknown }[];
/** The page's locale; English unless a test opens the Hungarian page. */
let locale: Locale;

/** The English texts with no Hungarian twin (the brand and language names have one). */
const ENGLISH_ONLY = (() => {
  const hungarian = new Set(Object.values(hu).flatMap((texts) => Object.values(texts)));
  return Object.values(en)
    .flatMap((texts) => Object.values(texts))
    .filter((text) => !(text.includes("{") || hungarian.has(text)));
})();

function englishOnScreen(): string[] {
  const shown = document.body.textContent ?? "";
  return ENGLISH_ONLY.filter((text) => shown.includes(text));
}

function callsTo(procedure: string) {
  return calls.filter((call) => call.procedure === procedure);
}

function seatsAnswer(): Answer {
  return seatsRefusal === null
    ? { data: { eventId: EVENT_ID, seats: seatsWith(seatsHeld ? "HELD" : "AVAILABLE") } }
    : { error: seatsRefusal };
}

function respond(answer: Answer): Response {
  if ("data" in answer) {
    return Response.json({ result: { data: superjson.serialize(answer.data) } });
  }
  const { message, ...data } = answer.error;
  const error = { message, code: -32000, data };
  return Response.json({ error: superjson.serialize(error) }, { status: data.httpStatus });
}

/** Answers tRPC requests the way the API route does; the network is the faked boundary. */
async function fakeApi(
  input: RequestInfo | URL,
  init?: { readonly method?: string; readonly body?: unknown },
): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const procedure = url.pathname.replace("/api/trpc/", "");
  const rawInput = init?.method === "POST" ? init.body : url.searchParams.get("input");
  const parsed: unknown =
    typeof rawInput === "string" ? superjson.deserialize(JSON.parse(rawInput)) : undefined;
  calls.push({ procedure, input: parsed });

  switch (procedure) {
    case "events.get":
      return respond({ data: event });
    case "seats.map": {
      const answer = seatsAnswer();
      if (seatsDelay !== null) {
        await seatsDelay;
      }
      return respond(answer);
    }
    case "queue.join":
      return respond(joinAnswer);
    case "queue.status": {
      const answer = statusAnswers.length > 1 ? statusAnswers.shift() : statusAnswers[0];
      return respond(answer ?? { data: { status: "NOT_QUEUED" } });
    }
    case "booking.holdSeats":
      if ("data" in holdAnswer) {
        seatsHeld = true;
      }
      return respond(holdAnswer);
    case "booking.activeHold":
      if (activeHoldDelay !== null) {
        await activeHoldDelay;
      }
      return respond(activeHoldAnswer);
    case "booking.releaseHold":
      seatsHeld = false;
      return respond(releaseAnswer ?? { data: { ...heldHold(), status: "RELEASED" } });
    default:
      return respond({
        error: { code: "NOT_FOUND", httpStatus: 404, message: `No procedure ${procedure}` },
      });
  }
}

function heldHold(expiresInMs = 10 * 60_000) {
  return {
    id: HOLD_ID,
    eventId: EVENT_ID,
    seatIds: [SEAT_A1, SEAT_A2],
    status: "HELD",
    holdExpiresAt: new Date(NOW.getTime() + expiresInMs),
    correlationId: CORRELATION_ID,
  };
}

const QUEUED_AT = (position: number, etaSeconds: number): Answer => ({
  data: { status: "QUEUED", position, etaSeconds },
});
const ADMITTED: Answer = { data: { status: "ADMITTED" } };
const NOT_QUEUED: Answer = { data: { status: "NOT_QUEUED" } };

/** Renders the page; pass the previous render's client to remount as in-app navigation does. */
function renderEventPage(
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  reactStrictMode = false,
) {
  const trpcClient = createTRPCClient<AppRouter>({
    links: [httpLink({ url: "http://localhost/api/trpc", transformer: superjson, fetch: fakeApi })],
  });
  const { unmount } = render(
    <TestIntlProvider locale={locale}>
      <QueryClientProvider client={queryClient}>
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          <EventPage eventId={EVENT_ID} />
        </TRPCProvider>
      </QueryClientProvider>
    </TestIntlProvider>,
    { reactStrictMode },
  );
  return { queryClient, unmount };
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** The browser's connection to the seat map stream, driven by the test. */
class FakeEventSource extends EventTarget {
  static opened: FakeEventSource[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readyState = FakeEventSource.CONNECTING;

  constructor(readonly url: string) {
    super();
    FakeEventSource.opened.push(this);
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }

  send(type: "seat-map" | "keep-alive", data: string) {
    this.readyState = FakeEventSource.OPEN;
    act(() => {
      this.dispatchEvent(new MessageEvent(type, { data }));
    });
  }

  sendSeats(status: "AVAILABLE" | "HELD") {
    this.send("seat-map", JSON.stringify({ eventId: EVENT_ID, seats: seatsWith(status) }));
  }

  /** The connection was lost and the browser is already reconnecting by itself. */
  drop() {
    this.readyState = FakeEventSource.CONNECTING;
    act(() => {
      this.dispatchEvent(new Event("error"));
    });
  }

  /** The server refused: the browser gives up. */
  refuse() {
    this.readyState = FakeEventSource.CLOSED;
    act(() => {
      this.dispatchEvent(new Event("error"));
    });
  }
}

function openConnections() {
  return FakeEventSource.opened.filter((source) => source.readyState !== FakeEventSource.CLOSED);
}

function connection(): FakeEventSource {
  const [source, ...others] = openConnections();
  if (source === undefined || others.length > 0) {
    throw new Error(`Expected one open connection, found ${openConnections().length}`);
  }
  return source;
}

/** Renders the admitted page with both seats selected and its stream delivering seats. */
async function admittedWithLiveSeats() {
  const page = await admittedWithBothSeatsSelected();
  connection().sendSeats("AVAILABLE");
  return page;
}

function seatButtons(status: string) {
  return screen.queryAllByRole("button", { name: new RegExp(`^Section Floor.*, ${status}$`) });
}

/** Renders the page already admitted and selects both seats. */
async function admittedWithBothSeatsSelected() {
  statusAnswers = [ADMITTED];
  const page = renderEventPage();
  await screen.findByRole("button", { name: /^Hold/ });
  fireEvent.click(
    await screen.findByRole("button", { name: "Section Floor, row A, seat 1, €99.00, available" }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Section Floor, row A, seat 2, €99.00, available" }),
  );
  return page;
}

beforeEach(() => {
  joinAnswer = QUEUED_AT(3, 1);
  statusAnswers = [NOT_QUEUED];
  holdAnswer = { data: heldHold() };
  releaseAnswer = null;
  activeHoldAnswer = { data: null };
  activeHoldDelay = null;
  seatsHeld = false;
  seatsRefusal = null;
  seatsDelay = null;
  calls = [];
  locale = "en";
  // Time is the faked boundary; it still advances on its own so Testing Library can wait.
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Queue room", () => {
  test("shows position and ETA, polls queue.status every 3 s and advances on admission", async () => {
    statusAnswers = [NOT_QUEUED, QUEUED_AT(3, 1), QUEUED_AT(2, 1), ADMITTED];
    renderEventPage();

    fireEvent.click(await screen.findByRole("button", { name: "Join the queue" }));

    const room = await screen.findByRole("region", { name: "Queue room" });
    expect((await within(room).findByText(/Position 3/)).textContent).toContain("Position 3");
    expect(room.textContent).toContain("about 1 second");
    expect(screen.queryByRole("button", { name: /^Hold/ })).toBeNull();
    const polls = callsTo("queue.status").length;

    await advance(3000);
    expect(callsTo("queue.status")).toHaveLength(polls + 1);
    expect(room.textContent).toContain("Position 2");

    await advance(3000);
    expect(callsTo("queue.status")).toHaveLength(polls + 2);
    expect(screen.queryByRole("region", { name: "Queue room" })).toBeNull();
    expect(screen.getByRole("status", { name: "Admission" }).textContent).toContain(
      "It's your turn",
    );
    expect(screen.getByRole("button", { name: /^Hold/ })).toBeTruthy();
  });

  test("a queue that has not opened yet says when it opens", async () => {
    joinAnswer = { data: { status: "NOT_OPEN", queueOpensAt: new Date("2027-03-01T13:30:00Z") } };
    renderEventPage();

    fireEvent.click(await screen.findByRole("button", { name: "Join the queue" }));

    const notice = await screen.findByText(/The queue opens/);
    expect(notice.textContent).toContain("Mar 1, 2027");
    expect(screen.queryByRole("region", { name: "Queue room" })).toBeNull();
  });

  test("an immediate admission polls queue.status before offering to hold", async () => {
    joinAnswer = { data: { status: "ADMISSIBLE" } };
    statusAnswers = [NOT_QUEUED, ADMITTED];
    renderEventPage();
    fireEvent.click(await screen.findByRole("button", { name: "Join the queue" }));

    await screen.findByRole("button", { name: /^Hold/ });

    const joinedAt = calls.findIndex((call) => call.procedure === "queue.join");
    expect(calls.slice(joinedAt).some((call) => call.procedure === "queue.status")).toBe(true);
  });
});

describe("Holding seats", () => {
  test("a successful hold sends the selected seats of this event", async () => {
    await admittedWithBothSeatsSelected();

    fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));

    await screen.findByRole("region", { name: "Your hold" });
    expect(callsTo("booking.holdSeats").map((call) => call.input)).toEqual([
      { eventId: EVENT_ID, seatIds: [SEAT_A1, SEAT_A2] },
    ]);
  });

  test.each([
    {
      name: "SEAT_UNAVAILABLE names the taken seats",
      error: {
        code: "CONFLICT",
        httpStatus: 409,
        message: "Refused",
        domainCode: "SEAT_UNAVAILABLE",
        seatIds: [SEAT_A2],
      },
      expected: ["just taken", "Section Floor, row A, seat 2"],
      absent: ["row A, seat 1"],
    },
    {
      name: "LIMIT_EXCEEDED explains the 6-seat limit",
      error: {
        code: "CONFLICT",
        httpStatus: 409,
        message: "Refused",
        domainCode: "LIMIT_EXCEEDED",
      },
      expected: ["at most 6 seats"],
      absent: ["just taken"],
    },
    {
      name: "BOOKING_BUSY asks to retry",
      error: {
        code: "TOO_MANY_REQUESTS",
        httpStatus: 429,
        message: "Refused",
        domainCode: "BOOKING_BUSY",
      },
      expected: ["busy", "try again"],
      absent: ["just taken"],
    },
    {
      name: "NOT_ON_SALE says tickets are not on sale yet",
      error: {
        code: "PRECONDITION_FAILED",
        httpStatus: 412,
        message: "Refused",
        domainCode: "NOT_ON_SALE",
      },
      expected: ["not on sale yet"],
      absent: ["just taken"],
    },
    {
      name: "a refusal without a domain code is the generic failure, whatever its message says",
      error: {
        code: "CONFLICT",
        httpStatus: 409,
        message: `SEAT_UNAVAILABLE: ${SEAT_A2}`,
      },
      expected: ["could not be held"],
      absent: ["just taken", "at most 6 seats"],
    },
    {
      name: "FORBIDDEN asks to rejoin the queue",
      error: {
        code: "FORBIDDEN",
        httpStatus: 403,
        message: `No valid admission for event ${EVENT_ID}; join its queue first`,
      },
      expected: ["admission", "join the queue again"],
      absent: ["just taken"],
    },
  ])("$name", async ({ error, expected, absent }) => {
    holdAnswer = { error };
    await admittedWithBothSeatsSelected();

    fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));

    const alert = await screen.findByRole("alert");
    for (const text of expected) {
      expect(alert.textContent?.toLowerCase()).toContain(text.toLowerCase());
    }
    for (const text of absent) {
      expect(alert.textContent?.toLowerCase()).not.toContain(text.toLowerCase());
    }
    expect(screen.queryByRole("region", { name: "Your hold" })).toBeNull();
  });

  test("FORBIDDEN stays on screen and the join button returns once the admission is gone", async () => {
    holdAnswer = {
      error: { code: "FORBIDDEN", httpStatus: 403, message: "No valid admission" },
    };
    await admittedWithBothSeatsSelected();
    statusAnswers = [NOT_QUEUED];

    fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));

    await screen.findByRole("button", { name: "Join the queue" });
    expect(screen.getByRole("alert").textContent).toContain("join the queue again");
    expect(screen.queryByRole("button", { name: /^Hold/ })).toBeNull();
  });

  test("a live hold stays on screen when the admission lapses", async () => {
    await admittedWithBothSeatsSelected();
    fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));
    await screen.findByRole("region", { name: "Your hold" });
    statusAnswers = [NOT_QUEUED];

    await advance(3000);

    expect(screen.getByRole("button", { name: "Join the queue" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Your hold" })).toBeTruthy();
    expect(screen.getByRole("timer")).toBeTruthy();
  });

  test("the four refusals are four different messages", async () => {
    const messages: string[] = [];
    for (const error of [
      {
        code: "CONFLICT",
        httpStatus: 409,
        message: "Refused",
        domainCode: "SEAT_UNAVAILABLE",
        seatIds: [SEAT_A1],
      },
      { code: "CONFLICT", httpStatus: 409, message: "Refused", domainCode: "LIMIT_EXCEEDED" },
      {
        code: "TOO_MANY_REQUESTS",
        httpStatus: 429,
        message: "Refused",
        domainCode: "BOOKING_BUSY",
      },
      { code: "FORBIDDEN", httpStatus: 403, message: "No valid admission" },
    ]) {
      holdAnswer = { error };
      await admittedWithBothSeatsSelected();
      fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));
      messages.push((await screen.findByRole("alert")).textContent ?? "");
      cleanup();
    }

    expect(new Set(messages).size).toBe(4);
  });
});

describe("The waiting room and the hold in Hungarian", () => {
  const NBSP = " ";

  async function admittedInHungarianWithBothSeatsSelected() {
    locale = "hu";
    statusAnswers = [ADMITTED];
    renderEventPage();
    await screen.findByRole("button", { name: /lefoglalása$/ });
    for (const seat of [1, 2]) {
      fireEvent.click(
        await screen.findByRole("button", {
          name: `Szektor: Floor, sor: A, szék: ${seat}, 99,00${NBSP}EUR, szabad`,
        }),
      );
    }
  }

  test("the queue room shows the position and the wait in Hungarian, then the admission", async () => {
    locale = "hu";
    statusAnswers = [NOT_QUEUED, QUEUED_AT(3, 1), QUEUED_AT(3, 120), ADMITTED];
    renderEventPage();

    fireEvent.click(await screen.findByRole("button", { name: "Beállok a sorba" }));

    const room = await screen.findByRole("region", { name: "Váróterem" });
    expect(await within(room).findByRole("status")).toHaveProperty(
      "textContent",
      "Helyed a sorban: 3. Várható várakozás: kb. 1 másodperc.",
    );
    expect(englishOnScreen()).toEqual([]);
    await advance(3000);
    expect(room.textContent).toContain("kb. 2 perc");

    await advance(3000);
    expect(screen.getByRole("status", { name: "Belépés" }).textContent).toBe(
      "Sorra kerültél. Válassz lent legfeljebb 6 helyet, és foglald le őket.",
    );
    expect(englishOnScreen()).toEqual([]);
  });

  test("a queue that has not opened yet says when it opens, in Hungarian date order", async () => {
    locale = "hu";
    joinAnswer = { data: { status: "NOT_OPEN", queueOpensAt: new Date("2027-03-01T13:30:00Z") } };
    renderEventPage();

    fireEvent.click(await screen.findByRole("button", { name: "Beállok a sorba" }));

    const notice = await screen.findByText(/A sor nyitása/);
    expect(notice.textContent).toMatch(/^A sor nyitása: 2027\. márc\. 1\. \d{1,2}:30\. Akkor/);
  });

  test("a failed join says so in Hungarian", async () => {
    locale = "hu";
    joinAnswer = { error: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, message: "Down" } };
    renderEventPage();

    fireEvent.click(await screen.findByRole("button", { name: "Beállok a sorba" }));

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Nem sikerült beállni a sorba. Próbáld újra.",
    );
  });

  test("the hold, its timer and the checkout read in Hungarian", async () => {
    await admittedInHungarianWithBothSeatsSelected();
    expect(screen.getByText("2 / 6 hely kiválasztva.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "2 hely lefoglalása" }));

    const hold = await screen.findByRole("region", { name: "Foglalásod" });
    expect(hold.textContent).toContain("Lefoglaltuk a helyeidet");
    expect(hold.textContent).toContain("Szektor: Floor, sor: A, szék: 1");
    expect(hold.textContent).toContain("Hátralévő idő: 10:00");
    expect(within(hold).getByRole("form", { name: "Pénztár" })).toBeTruthy();
    expect(within(hold).getByLabelText("E-mail-cím")).toBeTruthy();
    expect(within(hold).getByRole("button", { name: "Rendelés leadása" })).toBeTruthy();
    expect(englishOnScreen()).toEqual([]);

    fireEvent.click(within(hold).getByRole("button", { name: "Helyek felszabadítása" }));
    expect(await screen.findByText("A helyeket felszabadítottuk.")).toBeTruthy();
  });

  test("a hold refusal names the taken seats in Hungarian", async () => {
    holdAnswer = {
      error: {
        code: "CONFLICT",
        httpStatus: 409,
        message: "Refused",
        domainCode: "SEAT_UNAVAILABLE",
        seatIds: [SEAT_A1],
      },
    };
    await admittedInHungarianWithBothSeatsSelected();

    fireEvent.click(screen.getByRole("button", { name: "2 hely lefoglalása" }));

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Néhány helyedet épp most foglalták le: Szektor: Floor, sor: A, szék: 1. Válassz más helyeket.",
    );
  });

  test("an expired hold says so in Hungarian", async () => {
    holdAnswer = { data: heldHold(5_000) };
    await admittedInHungarianWithBothSeatsSelected();
    fireEvent.click(screen.getByRole("button", { name: "2 hely lefoglalása" }));
    await screen.findByRole("timer");

    await advance(5_000);

    expect(screen.getByRole("alert").textContent).toBe(
      "A foglalásod lejárt, a helyeit felszabadítottuk. Válassz újra helyeket.",
    );
  });
});

describe("Hold countdown and release", () => {
  test("counts down to the server's holdExpiresAt", async () => {
    await admittedWithBothSeatsSelected();
    fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));

    const timer = await screen.findByRole("timer");
    expect(timer.textContent).toBe("10:00");

    await advance(1000);
    expect(timer.textContent).toBe("9:59");

    await advance(59_000);
    expect(timer.textContent).toBe("9:00");
  });

  test("when the countdown ends the hold is gone and the buyer is told", async () => {
    holdAnswer = { data: heldHold(5_000) };
    await admittedWithBothSeatsSelected();
    fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));
    await screen.findByRole("timer");

    await advance(5_000);

    expect(screen.queryByRole("region", { name: "Your hold" })).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("Your hold expired");
  });

  test("the release button releases the hold", async () => {
    await admittedWithBothSeatsSelected();
    fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));
    const hold = await screen.findByRole("region", { name: "Your hold" });
    expect(hold.textContent).toContain("Section Floor, row A, seat 1");

    fireEvent.click(within(hold).getByRole("button", { name: "Release seats" }));

    await screen.findByText(/Seats released/);
    expect(callsTo("booking.releaseHold").map((call) => call.input)).toEqual([{ holdId: HOLD_ID }]);
    expect(screen.queryByRole("region", { name: "Your hold" })).toBeNull();
  });

  test("a release refused with HOLD_EXPIRED ends the hold and says it expired", async () => {
    releaseAnswer = {
      error: {
        code: "PRECONDITION_FAILED",
        httpStatus: 412,
        message: "Refused",
        domainCode: "HOLD_EXPIRED",
      },
    };
    await admittedWithBothSeatsSelected();
    fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));
    const hold = await screen.findByRole("region", { name: "Your hold" });

    fireEvent.click(within(hold).getByRole("button", { name: "Release seats" }));

    expect((await screen.findByRole("alert")).textContent).toContain("Your hold expired");
    expect(screen.queryByRole("region", { name: "Your hold" })).toBeNull();
  });
});

/** What activeHold returns: the holdSeats shape plus the seats priced. */
function restoredHold(expiresInMs = 10 * 60_000) {
  return {
    ...heldHold(expiresInMs),
    seats: [SEAT_A1, SEAT_A2].map((id) => ({ id, priceMinor: 9900, currency: "EUR" })),
  };
}

describe("A reload restores the active hold", () => {
  test("shows the session's live hold with its countdown, asking for this event", async () => {
    activeHoldAnswer = { data: restoredHold(4 * 60_000) };
    seatsHeld = true;
    renderEventPage();

    const hold = await screen.findByRole("region", { name: "Your hold" });
    expect(hold.textContent).toContain("Section Floor, row A, seat 1");
    expect(hold.textContent).toContain("Section Floor, row A, seat 2");
    expect(within(hold).getByRole("form", { name: "Checkout" })).toBeTruthy();
    const timer = within(hold).getByRole("timer");
    expect(timer.textContent).toBe("4:00");
    await advance(1000);
    expect(timer.textContent).toBe("3:59");
    expect(callsTo("booking.activeHold").map((call) => call.input)).toEqual([
      { eventId: EVENT_ID },
    ]);
  });

  test("a restored hold can be released, and it stays gone", async () => {
    activeHoldAnswer = { data: restoredHold() };
    seatsHeld = true;
    renderEventPage();
    const hold = await screen.findByRole("region", { name: "Your hold" });

    fireEvent.click(within(hold).getByRole("button", { name: "Release seats" }));

    await screen.findByText(/Seats released/);
    expect(callsTo("booking.releaseHold").map((call) => call.input)).toEqual([{ holdId: HOLD_ID }]);
    await advance(3000);
    expect(screen.queryByRole("region", { name: "Your hold" })).toBeNull();
  });

  test("a restored hold ends at its deadline like any other", async () => {
    activeHoldAnswer = { data: restoredHold(5_000) };
    seatsHeld = true;
    renderEventPage();
    await screen.findByRole("region", { name: "Your hold" });

    await advance(5_000);

    expect(screen.queryByRole("region", { name: "Your hold" })).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("Your hold expired");
  });

  test("with no live hold on the server (expired or released while closed) none is shown", async () => {
    activeHoldAnswer = { data: null };
    statusAnswers = [ADMITTED];
    renderEventPage();

    await screen.findByRole("button", { name: /^Hold/ });
    await screen.findByRole("button", { name: "Section Floor, row A, seat 1, €99.00, available" });
    expect(callsTo("booking.activeHold")).toHaveLength(1);
    expect(screen.queryByRole("region", { name: "Your hold" })).toBeNull();
    expect(screen.queryByRole("timer")).toBeNull();
  });

  test("a hold made on the page is shown again after navigating away and back", async () => {
    const { queryClient, unmount } = await admittedWithBothSeatsSelected();
    fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));
    await screen.findByRole("region", { name: "Your hold" });
    // The first visit cached activeHold's `null`; the server now holds the seats.
    activeHoldAnswer = { data: restoredHold() };

    unmount();
    renderEventPage(queryClient);

    const hold = await screen.findByRole("region", { name: "Your hold" });
    expect(within(hold).getByRole("button", { name: "Release seats" })).toBeTruthy();
    expect(callsTo("booking.activeHold")).toHaveLength(2);
  });

  test("a hold ended in another tab is not brought back from the cache on remount", async () => {
    activeHoldAnswer = { data: restoredHold() };
    seatsHeld = true;
    const { queryClient, unmount } = renderEventPage();
    await screen.findByRole("region", { name: "Your hold" });
    activeHoldAnswer = { data: null };

    unmount();
    renderEventPage(queryClient);

    await vi.waitFor(() => expect(callsTo("booking.activeHold")).toHaveLength(2));
    await vi.waitFor(() => expect(screen.queryByRole("region", { name: "Your hold" })).toBeNull());
  });

  test("a restore answer that arrives after the hold was released does not bring it back", async () => {
    let answerRestore: (() => void) | undefined;
    activeHoldDelay = new Promise((resolve) => {
      answerRestore = resolve;
    });
    await admittedWithBothSeatsSelected();
    await vi.waitFor(() => expect(callsTo("booking.activeHold")).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));
    const hold = await screen.findByRole("region", { name: "Your hold" });
    fireEvent.click(within(hold).getByRole("button", { name: "Release seats" }));
    await screen.findByText(/Seats released/);

    // The read started before the hold existed and answers as if it were still live.
    activeHoldAnswer = { data: restoredHold() };
    answerRestore?.();
    await advance(1000);

    expect(screen.queryByRole("region", { name: "Your hold" })).toBeNull();
    expect(screen.getByText(/Seats released/)).toBeTruthy();
  });

  test("a cached hold expiring during the remount read does not cancel the newer live hold", async () => {
    activeHoldAnswer = { data: restoredHold(3000) };
    seatsHeld = true;
    const { queryClient, unmount } = renderEventPage();
    await screen.findByRole("region", { name: "Your hold" });
    unmount();

    let answerRestore: (() => void) | undefined;
    activeHoldDelay = new Promise((resolve) => {
      answerRestore = resolve;
    });
    const newerHoldId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const newerSeatId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    activeHoldAnswer = {
      data: {
        ...restoredHold(),
        id: newerHoldId,
        seatIds: [newerSeatId],
        seats: [{ id: newerSeatId, priceMinor: 9900, currency: "EUR" }],
      },
    };
    renderEventPage(queryClient);
    await vi.waitFor(() => expect(callsTo("booking.activeHold")).toHaveLength(2));

    // The cached hold's deadline passes while the fresh read is still out.
    await advance(4000);
    answerRestore?.();
    await advance(1000);

    const hold = await screen.findByRole("region", { name: "Your hold" });
    expect(hold.textContent).toContain("a seat no longer on the map");
    expect(hold.textContent).not.toContain("row A, seat 1");
    expect(screen.queryByText(/Your hold expired/)).toBeNull();
    fireEvent.click(within(hold).getByRole("button", { name: "Release seats" }));
    await vi.waitFor(() =>
      expect(callsTo("booking.releaseHold").map((call) => call.input)).toEqual([
        { holdId: newerHoldId },
      ]),
    );
  });
});

describe("Heartbeat", () => {
  test("the seat map keeps polling queue.status and seats.map every 3 s once admitted", async () => {
    await admittedWithBothSeatsSelected();
    const statusPolls = callsTo("queue.status").length;
    const seatPolls = callsTo("seats.map").length;

    await advance(9000);

    expect(callsTo("queue.status")).toHaveLength(statusPolls + 3);
    expect(callsTo("seats.map")).toHaveLength(seatPolls + 3);
  });

  test("a seats.map refresh refused with TOO_MANY_REQUESTS keeps the last seats and the hold controls", async () => {
    await admittedWithBothSeatsSelected();
    seatsRefusal = {
      code: "TOO_MANY_REQUESTS",
      httpStatus: 429,
      message: "Too many catalog queries; retry in 30000 ms",
      retryAfterMs: 30_000,
    };

    await advance(3000);

    expect(await screen.findByText(/seat map could not be refreshed/i)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Section Floor, row A, seat/ })).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));
    expect(await screen.findByRole("timer")).toBeTruthy();
  });

  test("polling continues while seats are held", async () => {
    await admittedWithBothSeatsSelected();
    fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));
    await screen.findByRole("timer");
    const statusPolls = callsTo("queue.status").length;

    await advance(9000);

    expect(callsTo("queue.status")).toHaveLength(statusPolls + 3);
  });

  test("a visitor who has not joined is not polled", async () => {
    renderEventPage();
    await screen.findByRole("button", { name: "Join the queue" });
    const statusPolls = callsTo("queue.status").length;

    await advance(9000);

    expect(callsTo("queue.status")).toHaveLength(statusPolls);
  });
});

describe("Live seat map", () => {
  beforeEach(() => {
    FakeEventSource.opened = [];
    vi.stubGlobal("EventSource", FakeEventSource);
  });

  test("an admitted buyer sees each update of the stream, and only queue.status is polled", async () => {
    await admittedWithLiveSeats();
    expect(connection().url).toBe(`/api/seat-map/stream?eventId=${EVENT_ID}`);
    const seatPolls = callsTo("seats.map").length;
    const statusPolls = callsTo("queue.status").length;

    connection().sendSeats("HELD");
    expect(seatButtons("held")).toHaveLength(2);
    connection().sendSeats("AVAILABLE");
    expect(seatButtons("available")).toHaveLength(2);
    await advance(9000);

    expect(callsTo("seats.map")).toHaveLength(seatPolls);
    expect(callsTo("queue.status")).toHaveLength(statusPolls + 3);
    expect(FakeEventSource.opened).toHaveLength(1);
  });

  test("a visitor who is not admitted opens no stream", async () => {
    statusAnswers = [QUEUED_AT(3, 1)];
    renderEventPage();
    await screen.findByRole("region", { name: "Queue room" });
    await vi.waitFor(() => expect(seatButtons("available")).toHaveLength(2));

    expect(FakeEventSource.opened).toHaveLength(0);
  });

  test.each([
    { name: "is refused", fail: async (source: FakeEventSource) => source.refuse() },
    {
      name: "is lost and does not come back",
      fail: async (source: FakeEventSource) => source.drop(),
    },
    {
      name: "sends something that is not a seat map",
      fail: async (source: FakeEventSource) => source.send("seat-map", '{"seats":"none"}'),
    },
    {
      name: "sends something that is not JSON",
      fail: async (source: FakeEventSource) => source.send("seat-map", "<html>"),
    },
    { name: "goes silent", fail: () => advance(15_000) },
  ])(
    "when the stream $name, polling takes over and the hold stays, until a new connection works",
    async ({ fail }) => {
      await admittedWithLiveSeats();
      fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));
      await screen.findByRole("form", { name: "Checkout" });
      await advance(0);
      const seatPolls = callsTo("seats.map").length;

      await fail(connection());
      expect(callsTo("seats.map")).toHaveLength(seatPolls);
      const statusPolls = callsTo("queue.status").length;
      expect(seatButtons("held")).toHaveLength(2);
      await advance(9000);

      expect(callsTo("seats.map")).toHaveLength(seatPolls + 3);
      expect(callsTo("queue.status")).toHaveLength(statusPolls + 3);
      expect(screen.getByRole("form", { name: "Checkout" })).toBeTruthy();
      expect(seatButtons("held")).toHaveLength(2);

      while (openConnections().length === 0) {
        await advance(1000);
      }
      connection().sendSeats("HELD");
      const pollsWhenBack = callsTo("seats.map").length;
      await advance(9000);
      expect(callsTo("seats.map")).toHaveLength(pollsWhenBack);
    },
  );

  test("a connection that opens but never delivers leaves the polling on", async () => {
    await admittedWithBothSeatsSelected();
    const seatPolls = callsTo("seats.map").length;

    await advance(30_000);

    expect(callsTo("seats.map")).toHaveLength(seatPolls + 10);
    expect(openConnections().length).toBeLessThanOrEqual(1);
  });

  test("keep-alive messages keep the stream live while no seat changes", async () => {
    await admittedWithLiveSeats();
    const seatPolls = callsTo("seats.map").length;

    for (let sent = 0; sent < 6; sent += 1) {
      await advance(5000);
      connection().send("keep-alive", "{}");
    }

    expect(callsTo("seats.map")).toHaveLength(seatPolls);
    expect(FakeEventSource.opened).toHaveLength(1);
  });

  test("a planned reconnect keeps the seats, shows no error and needs no poll", async () => {
    await admittedWithLiveSeats();
    // A refresh that failed meanwhile says nothing about seats the stream keeps current.
    seatsRefusal = { code: "TOO_MANY_REQUESTS", httpStatus: 429, message: "Too many" };
    fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));
    await screen.findByRole("timer");
    await advance(100);
    const seatPolls = callsTo("seats.map").length;
    expect(screen.queryByText(/could not be refreshed/)).toBeNull();

    connection().drop();
    expect(screen.queryByText(/could not be refreshed/)).toBeNull();
    await advance(1000);
    expect(screen.queryByText(/could not be refreshed/)).toBeNull();
    expect(seatButtons("available")).toHaveLength(2);
    connection().sendSeats("HELD");
    await advance(9000);

    expect(seatButtons("held")).toHaveLength(2);
    expect(callsTo("seats.map")).toHaveLength(seatPolls);
    expect(FakeEventSource.opened).toHaveLength(1);
  });

  test("seats from the stream replace a failed poll's message", async () => {
    await admittedWithBothSeatsSelected();
    seatsRefusal = { code: "TOO_MANY_REQUESTS", httpStatus: 429, message: "Too many" };
    await advance(3000);
    expect(await screen.findByText(/could not be refreshed/)).toBeTruthy();

    connection().sendSeats("HELD");

    expect(screen.queryByText(/could not be refreshed/)).toBeNull();
    expect(seatButtons("held")).toHaveLength(2);
  });

  test("a seats.map answer already on its way does not replace newer seats", async () => {
    await admittedWithBothSeatsSelected();
    let deliver: (() => void) | undefined;
    seatsDelay = new Promise((resolve) => {
      deliver = resolve;
    });
    const seatPolls = callsTo("seats.map").length;
    await advance(3000);
    expect(callsTo("seats.map")).toHaveLength(seatPolls + 1);

    connection().sendSeats("HELD");
    deliver?.();
    await advance(1000);

    expect(seatButtons("held")).toHaveLength(2);
  });

  test("the buyer's own hold shows on the map without waiting for the stream", async () => {
    await admittedWithLiveSeats();

    fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));

    await vi.waitFor(() => expect(seatButtons("held")).toHaveLength(2));
  });

  test("a keep-alive replaces a seats.map answer that showed a state the stream never saw", async () => {
    await admittedWithLiveSeats();
    // Held and freed between two reads of the stream: it has no newer seats to send.
    fireEvent.click(screen.getByRole("button", { name: "Hold 2 seats" }));
    await vi.waitFor(() => expect(seatButtons("held")).toHaveLength(2));

    // Right after the answer the stream may still be about to send it, so nothing flickers back.
    connection().send("keep-alive", "{}");
    await advance(0);
    expect(seatButtons("held")).toHaveLength(2);

    await advance(5000);
    connection().send("keep-alive", "{}");
    await advance(0);
    expect(seatButtons("available")).toHaveLength(2);
  });

  test("returning to the tab or the network does not read seats.map while the stream is live", async () => {
    await admittedWithLiveSeats();
    const seatPolls = callsTo("seats.map").length;
    const statusPolls = callsTo("queue.status").length;

    window.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
    await advance(100);

    expect(callsTo("queue.status").length).toBeGreaterThan(statusPolls);
    expect(callsTo("seats.map")).toHaveLength(seatPolls);
  });

  test("losing the admission closes the stream for good", async () => {
    await admittedWithLiveSeats();
    statusAnswers = [NOT_QUEUED];
    await advance(3000);
    await screen.findByRole("button", { name: "Join the queue" });
    const opened = FakeEventSource.opened.length;

    await advance(60_000);

    expect(openConnections()).toHaveLength(0);
    expect(FakeEventSource.opened).toHaveLength(opened);
  });

  test.each([
    { name: "live", prepare: () => connection().sendSeats("AVAILABLE") },
    { name: "waiting to reopen", prepare: () => connection().refuse() },
  ])(
    "leaving the page while the stream is $name leaves nothing behind, in StrictMode too",
    async ({ prepare }) => {
      statusAnswers = [ADMITTED];
      const { unmount } = renderEventPage(undefined, true);
      await screen.findByRole("button", { name: /^Hold/ });
      prepare();
      const opened = FakeEventSource.opened.length;

      unmount();
      await advance(60_000);

      expect(openConnections()).toHaveLength(0);
      expect(FakeEventSource.opened).toHaveLength(opened);
    },
  );
});
