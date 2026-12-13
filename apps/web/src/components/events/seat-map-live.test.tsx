// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createTRPCClient, httpLink } from "@trpc/client";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TestIntlProvider } from "@/i18n/testing";
import type { AppRouter } from "@/server/routers/_app";
import { TRPCProvider } from "@/trpc/react";
import { EventPage } from "./event-page";

const NOW = new Date("2027-03-01T12:00:00.000Z");
const EVENT_ID = "11111111-1111-4111-8111-111111111111";
const SEAT_A1 = "55555555-5555-4555-8555-555555555555";
const SEAT_A2 = "66666666-6666-4666-8666-666666666666";

type Status = "AVAILABLE" | "HELD" | "IN_CHECKOUT" | "SOLD";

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

function seatMap(a1: Status, a2: Status = "AVAILABLE") {
  return {
    eventId: EVENT_ID,
    seats: [
      {
        id: SEAT_A1,
        section: "Floor",
        row: "A",
        number: 1,
        status: a1,
        priceMinor: 9900,
        currency: "EUR",
      },
      {
        id: SEAT_A2,
        section: "Floor",
        row: "A",
        number: 2,
        status: a2,
        priceMinor: 9900,
        currency: "EUR",
      },
    ],
  };
}

let calls: string[];

function respond(data: unknown): Response {
  return Response.json({ result: { data: superjson.serialize(data) } });
}

/** Answers the tRPC requests of an admitted buyer's page; the network is the faked boundary. */
async function fakeApi(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const procedure = url.pathname.replace("/api/trpc/", "");
  calls.push(procedure);
  switch (procedure) {
    case "events.get":
      return respond(event);
    case "seats.map":
      return respond(seatMap("AVAILABLE"));
    case "queue.status":
      return respond({ status: "ADMITTED" });
    case "booking.activeHold":
      return respond(null);
    default:
      return Response.json(
        {
          error: superjson.serialize({
            message: procedure,
            code: -32004,
            data: { code: "NOT_FOUND", httpStatus: 404 },
          }),
        },
        { status: 404 },
      );
  }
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

  /** Delivers a seat map, then lets TanStack Query's batched notifications (a timer) render it. */
  async sendSeats(a1: Status, a2: Status = "AVAILABLE") {
    this.readyState = FakeEventSource.OPEN;
    await act(async () => {
      this.dispatchEvent(new MessageEvent("seat-map", { data: JSON.stringify(seatMap(a1, a2)) }));
      await vi.advanceTimersByTimeAsync(0);
    });
  }
}

function connection(): FakeEventSource {
  const open = FakeEventSource.opened.filter(
    (source) => source.readyState !== FakeEventSource.CLOSED,
  );
  const [source] = open;
  if (source === undefined || open.length !== 1) {
    throw new Error(`Expected one open connection, found ${open.length}`);
  }
  return source;
}

function callsTo(procedure: string): number {
  return calls.filter((call) => call === procedure).length;
}

/** Renders the event page of an admitted buyer whose seat map stream has delivered its first map. */
async function admittedWithLiveSeats() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const trpcClient = createTRPCClient<AppRouter>({
    links: [httpLink({ url: "http://localhost/api/trpc", transformer: superjson, fetch: fakeApi })],
  });
  render(
    <TestIntlProvider>
      <QueryClientProvider client={queryClient}>
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          <EventPage eventId={EVENT_ID} />
        </TRPCProvider>
      </QueryClientProvider>
    </TestIntlProvider>,
  );
  // The hold controls show once queue.status, seats.map and booking.activeHold have answered.
  await screen.findByRole("button", { name: /^Hold/ });
  await connection().sendSeats("AVAILABLE");
}

function drawnSeat(number: number): HTMLElement {
  const row = within(screen.getByRole("group", { name: "Section Floor" })).getByRole("group", {
    name: "Row A",
  });
  const seat = within(row).getAllByRole("button")[number - 1];
  if (seat === undefined) {
    throw new Error(`No seat ${number} in row A`);
  }
  return seat;
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  calls = [];
  FakeEventSource.opened = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  // Time is the faked boundary; it still advances on its own so Testing Library can wait.
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Drawn seat map over the live stream", () => {
  test("a hold and then a release change the drawn seat without a reload or a seats.map poll", async () => {
    await admittedWithLiveSeats();
    const seat = drawnSeat(1);
    const seatPolls = callsTo("seats.map");
    const statusPolls = callsTo("queue.status");

    await connection().sendSeats("HELD");
    expect(drawnSeat(1)).toBe(seat);
    expect(seat.getAttribute("aria-label")).toBe("Section Floor, row A, seat 1, €99.00, held");
    expect(seat.getAttribute("data-status")).toBe("held");
    expect(seat.getAttribute("aria-disabled")).toBe("true");

    await connection().sendSeats("AVAILABLE");
    expect(drawnSeat(1)).toBe(seat);
    expect(seat.getAttribute("aria-label")).toBe("Section Floor, row A, seat 1, €99.00, available");
    expect(seat.getAttribute("data-status")).toBe("available");
    expect(seat.getAttribute("aria-disabled")).toBe("false");

    await advance(9000);
    expect(callsTo("seats.map")).toBe(seatPolls);
    expect(callsTo("queue.status")).toBe(statusPolls + 3);
    expect(FakeEventSource.opened).toHaveLength(1);
  });

  test("a selected seat taken over the stream can still be deselected, then not selected again", async () => {
    await admittedWithLiveSeats();
    const seat = drawnSeat(2);
    fireEvent.click(seat);
    expect(seat.getAttribute("aria-pressed")).toBe("true");

    await connection().sendSeats("AVAILABLE", "IN_CHECKOUT");
    expect(seat.getAttribute("data-status")).toBe("in-checkout");
    expect(seat.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(seat);
    expect(seat.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(seat);
    expect(seat.getAttribute("aria-pressed")).toBe("false");
    expect(seat.getAttribute("aria-disabled")).toBe("true");
  });
});
