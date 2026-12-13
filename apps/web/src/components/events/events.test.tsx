// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createTRPCClient, httpLink } from "@trpc/client";
import type { ReactNode } from "react";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Locale } from "@/i18n/routing";
import { TestIntlProvider } from "@/i18n/testing";
import type { AppRouter } from "@/server/routers/_app";
import { TRPCProvider } from "@/trpc/react";
import en from "../../../messages/en.json";
import hu from "../../../messages/hu.json";
import { EventPage } from "./event-page";
import { EventsList } from "./events-list";

// The address bar is the browser's: the router hook reading it is the faked boundary.
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

const NOW = new Date("2027-03-01T12:00:00.000Z");
const ON_SALE_EVENT = "11111111-1111-4111-8111-111111111111";
const UPCOMING_EVENT = "22222222-2222-4222-8222-222222222222";

const events = [
  {
    id: ON_SALE_EVENT,
    name: "Arena Night",
    venueName: "Budapest Arena",
    // The same instant for both events: each card shows it in its own venue's zone.
    startsAt: new Date("2027-05-20T18:30:00.000Z"),
    category: "CONCERT",
    city: "Budapest",
    timeZone: "Europe/Budapest",
    onSaleAt: new Date("2027-02-01T10:00:00.000Z"),
    queueOpensAt: new Date("2027-02-01T09:30:00.000Z"),
    queueClosesAt: new Date("2027-02-01T12:00:00.000Z"),
    demo: true,
  },
  {
    id: UPCOMING_EVENT,
    name: "Summer Gala",
    venueName: "Opera House",
    startsAt: new Date("2027-05-20T18:30:00.000Z"),
    category: "THEATRE",
    city: "London",
    timeZone: "Europe/London",
    onSaleAt: new Date("2027-04-01T10:00:00.000Z"),
    queueOpensAt: new Date("2027-04-01T09:30:00.000Z"),
    queueClosesAt: new Date("2027-04-01T12:00:00.000Z"),
    demo: false,
  },
];

const sections = [
  { id: "33333333-3333-4333-8333-333333333333", name: "Floor", priceMinor: 9900, currency: "EUR" },
  {
    id: "44444444-4444-4444-8444-444444444444",
    name: "Balcony",
    priceMinor: 4550,
    currency: "EUR",
  },
];

const seats = [
  {
    id: "55555555-5555-4555-8555-555555555555",
    section: "Balcony",
    row: "A",
    number: 1,
    status: "SOLD",
    priceMinor: 4550,
    currency: "EUR",
  },
  {
    id: "66666666-6666-4666-8666-666666666666",
    section: "Floor",
    row: "A",
    number: 1,
    status: "AVAILABLE",
    priceMinor: 9900,
    currency: "EUR",
  },
];

/** The inputs `events.list` was called with, in order. */
let listInputs: Record<string, unknown>[] = [];
/** Pages `events.list` answers by cursor; the first page (no cursor) is every listed event. */
let laterPages: Record<string, typeof events> = {};

function listAnswer(input: Record<string, unknown>) {
  const cursor = typeof input["cursor"] === "string" ? input["cursor"] : undefined;
  if (cursor === undefined) {
    const next = Object.keys(laterPages)[0] ?? null;
    return { items: events, nextCursor: next };
  }
  const keys = Object.keys(laterPages);
  return {
    items: laterPages[cursor] ?? [],
    nextCursor: keys[keys.indexOf(cursor) + 1] ?? null,
  };
}

/** Answers tRPC GET requests the way the API route does; the network is the faked boundary. */
async function fakeApi(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const procedure = url.pathname.replace("/api/trpc/", "");
  const rawInput = url.searchParams.get("input");
  const parsed: unknown =
    rawInput === null ? undefined : superjson.deserialize(JSON.parse(rawInput));
  const eventId =
    typeof parsed === "object" && parsed !== null && "eventId" in parsed
      ? parsed.eventId
      : undefined;
  const event = events.find((candidate) => candidate.id === eventId);

  if (procedure === "events.list") {
    const input = typeof parsed === "object" && parsed !== null ? { ...parsed } : {};
    listInputs.push(input);
    return ok(listAnswer(input));
  }
  if (event === undefined) {
    return notFound(`Event ${String(eventId)} not found`);
  }
  if (procedure === "events.get") {
    return ok({ ...event, sections });
  }
  if (procedure === "seats.map") {
    return ok({ eventId: event.id, seats });
  }
  return notFound(`No procedure ${procedure}`);
}

function ok(data: unknown): Response {
  return Response.json({ result: { data: superjson.serialize(data) } });
}

function notFound(message: string): Response {
  const error = { message, code: -32004, data: { code: "NOT_FOUND", httpStatus: 404 } };
  return Response.json({ error: superjson.serialize(error) }, { status: 404 });
}

const NBSP = " ";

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

function renderWithApi(ui: ReactNode, locale: Locale = "en") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const trpcClient = createTRPCClient<AppRouter>({
    links: [httpLink({ url: "http://localhost/api/trpc", transformer: superjson, fetch: fakeApi })],
  });
  const tree = (content: ReactNode) => (
    <TestIntlProvider locale={locale}>
      <QueryClientProvider client={queryClient}>
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          {content}
        </TRPCProvider>
      </QueryClientProvider>
    </TestIntlProvider>
  );
  const view = render(tree(ui));
  // Renders the tree again, as Next.js does on a navigation that keeps the page mounted.
  return { rerender: (next: ReactNode) => view.rerender(tree(next)) };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  listInputs = [];
  laterPages = {};
  window.history.replaceState(null, "", "/en/events");
});

/** The filters of each `events.list` request, without the paging fields tRPC adds. */
function requestedFilters(): Record<string, unknown>[] {
  return listInputs.map((input) =>
    Object.fromEntries(
      Object.entries(input).filter(([name]) => name !== "cursor" && name !== "direction"),
    ),
  );
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("EventsList", () => {
  test("lists each event with its venue, on-sale date, status and a link to its page", async () => {
    renderWithApi(<EventsList />);

    const arena = await screen.findByRole("link", { name: "Arena Night" });
    expect(arena.getAttribute("href")).toBe(`/en/events/${ON_SALE_EVENT}`);
    expect(screen.getByRole("link", { name: "Summer Gala" }).getAttribute("href")).toBe(
      `/en/events/${UPCOMING_EVENT}`,
    );

    const [first, second] = screen.getAllByRole("listitem");
    expect(first?.textContent).toContain("Budapest Arena");
    expect(first?.textContent).toContain("On sale now");
    expect(second?.textContent).toContain("Opera House");
    expect(second?.textContent).toContain("Upcoming");
    expect(second?.textContent).toContain("Apr 1, 2027");
  });

  test("on a Hungarian page an event card links to the event's Hungarian page", async () => {
    renderWithApi(<EventsList />, "hu");

    const arena = await screen.findByRole("link", { name: "Arena Night" });
    expect(arena.getAttribute("href")).toBe(`/hu/events/${ON_SALE_EVENT}`);
  });

  test("on a Hungarian page the list reads in Hungarian, with Hungarian dates", async () => {
    renderWithApi(<EventsList />, "hu");

    await screen.findByRole("link", { name: "Arena Night" });
    const [first, second] = screen.getAllByRole("listitem");
    expect(first?.textContent).toContain("Jegyek kaphatók");
    expect(second?.textContent).toContain("Hamarosan");
    expect(second?.textContent).toContain("Jegyárusítás kezdete: 2027. ápr. 1.");
    expect(englishOnScreen()).toEqual([]);
  });

  test("on a Hungarian page an empty catalog says so in Hungarian", async () => {
    const listed = events.splice(0);
    try {
      renderWithApi(<EventsList />, "hu");
      expect(await screen.findByText("Még nincs esemény.")).toBeTruthy();
    } finally {
      events.push(...listed);
    }
  });

  test("each card shows the start in its venue's local time, so one instant reads differently per venue", async () => {
    renderWithApi(<EventsList />);

    await screen.findByRole("link", { name: "Arena Night" });
    const [first, second] = screen.getAllByRole("listitem");
    expect(first?.textContent).toContain("Starts May 20, 2027, 8:30 PM GMT+2");
    expect(second?.textContent).toContain("Starts May 20, 2027, 7:30 PM GMT+1");
    const start = first?.querySelector("time[datetime='2027-05-20T18:30:00.000Z']");
    expect(start?.textContent).toBe("May 20, 2027, 8:30 PM GMT+2");
  });

  test("on a Hungarian page each card shows the start in its venue's local time, in Hungarian", async () => {
    renderWithApi(<EventsList />, "hu");

    await screen.findByRole("link", { name: "Arena Night" });
    const [first, second] = screen.getAllByRole("listitem");
    expect(first?.textContent).toContain("Kezdés: 2027. máj. 20. 20:30 CEST");
    expect(second?.textContent).toContain("Kezdés: 2027. máj. 20. 19:30 GMT+1");
  });

  test("renders every event as an event card", async () => {
    renderWithApi(<EventsList />);

    await screen.findByRole("article", { name: "Arena Night" });
    const cards = screen.getAllByRole("article");
    expect(cards.map((card) => card.getAttribute("aria-label"))).toEqual([
      "Arena Night",
      "Summer Gala",
    ]);
    const [first, second] = screen.getAllByRole("listitem");
    expect(first?.contains(cards[0] ?? null)).toBe(true);
    expect(second?.contains(cards[1] ?? null)).toBe(true);
  });
});

describe("EventsList search and filters", () => {
  test("restores its filters from the URL query string and asks for those events", async () => {
    window.history.replaceState(
      null,
      "",
      "/en/events?q=jazz&category=CONCERT&city=London&from=2027-03-01&to=2027-03-31&availableOnly=true",
    );
    renderWithApi(<EventsList />);

    await screen.findByRole("link", { name: "Arena Night" });
    expect(requestedFilters()).toEqual([
      {
        q: "jazz",
        category: "CONCERT",
        city: "London",
        from: "2027-03-01",
        to: "2027-03-31",
        availableOnly: true,
      },
    ]);
    const form = screen.getByRole("form", { name: "Search events" });
    expect(within(form).getByRole("searchbox", { name: "Event or venue" })).toHaveProperty(
      "value",
      "jazz",
    );
    expect(within(form).getByRole("combobox", { name: "Category" })).toHaveProperty(
      "value",
      "CONCERT",
    );
    expect(within(form).getByRole("textbox", { name: "City" })).toHaveProperty("value", "London");
    expect(within(form).getByLabelText("From")).toHaveProperty("value", "2027-03-01");
    expect(within(form).getByLabelText("To")).toHaveProperty("value", "2027-03-31");
    expect(
      within(form).getByRole("checkbox", { name: "Only events with free seats" }),
    ).toHaveProperty("checked", true);
  });

  test("ignores query values that are not valid filters", async () => {
    window.history.replaceState(null, "", "/en/events?from=e2e&category=OPERA&q=jazz");
    renderWithApi(<EventsList />);

    await screen.findByRole("link", { name: "Arena Night" });
    expect(requestedFilters()).toEqual([{ q: "jazz" }]);
  });

  test("a search keeps its filters in the URL, so the shared URL shows the same results", async () => {
    const user = userEvent.setup();
    renderWithApi(<EventsList />);
    await screen.findByRole("link", { name: "Arena Night" });

    await user.type(screen.getByRole("searchbox", { name: "Event or venue" }), "Színház");
    await user.selectOptions(screen.getByRole("combobox", { name: "Category" }), "THEATRE");
    await user.click(screen.getByRole("checkbox", { name: "Only events with free seats" }));
    await user.click(screen.getByRole("button", { name: "Search" }));

    await vi.waitFor(() => expect(listInputs).toHaveLength(2));
    const searched = { q: "Színház", category: "THEATRE", availableOnly: true };
    expect(requestedFilters()[1]).toEqual(searched);
    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({
      q: "Színház",
      category: "THEATRE",
      availableOnly: "true",
    });
    expect(window.location.pathname).toBe("/en/events");

    // The shared URL: a fresh page on it asks for the same events.
    cleanup();
    listInputs = [];
    renderWithApi(<EventsList />);
    await screen.findByRole("link", { name: "Arena Night" });
    expect(requestedFilters()).toEqual([searched]);
  });

  test("a navigation to the same page with another query applies it without a remount", async () => {
    window.history.replaceState(null, "", "/en/events?city=London");
    const view = renderWithApi(<EventsList />);
    await screen.findByRole("link", { name: "Arena Night" });
    const form = screen.getByRole("form", { name: "Search events" });
    expect(screen.getByRole("textbox", { name: "City" })).toHaveProperty("value", "London");

    // The header's Events link: same page, no query; Next.js keeps the component's state.
    window.history.replaceState(null, "", "/en/events");
    view.rerender(<EventsList />);

    await vi.waitFor(() => expect(requestedFilters()).toEqual([{ city: "London" }, {}]));
    expect(screen.getByRole("textbox", { name: "City" })).toHaveProperty("value", "");
    expect(screen.getByRole("form", { name: "Search events" })).toBe(form);
  });

  test("clearing the filters lists every event and empties the query string", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/en/events?city=London");
    renderWithApi(<EventsList />);
    await screen.findByRole("link", { name: "Arena Night" });

    await user.click(screen.getByRole("button", { name: "Clear filters" }));

    await vi.waitFor(() => expect(requestedFilters()).toEqual([{ city: "London" }, {}]));
    expect(window.location.search).toBe("");
    expect(screen.getByRole("textbox", { name: "City" })).toHaveProperty("value", "");
  });

  test("loads further pages with the cursor until the last one", async () => {
    const user = userEvent.setup();
    laterPages = {
      "page-2": events
        .slice(1)
        .map((event) => ({ ...event, id: "77777777-7777-4777-8777-777777777777", name: "Encore" })),
    };
    renderWithApi(<EventsList />);
    await screen.findByRole("link", { name: "Arena Night" });

    await user.click(screen.getByRole("button", { name: "Load more events" }));

    expect(await screen.findByRole("link", { name: "Encore" })).toBeTruthy();
    expect(listInputs.map((input) => input["cursor"])).toEqual([undefined, "page-2"]);
    expect(screen.getAllByRole("article")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: "Load more events" })).toBeNull();
  });

  test("a search that matches nothing says so", async () => {
    window.history.replaceState(null, "", "/en/events?q=nothing");
    const listed = events.splice(0);
    try {
      renderWithApi(<EventsList />);
      expect(await screen.findByText("No events match these filters.")).toBeTruthy();
    } finally {
      events.push(...listed);
    }
  });

  test("on a Hungarian page the search form reads in Hungarian", async () => {
    renderWithApi(<EventsList />, "hu");

    await screen.findByRole("link", { name: "Arena Night" });
    expect(screen.getByRole("form", { name: "Események keresése" })).toBeTruthy();
    expect(englishOnScreen()).toEqual([]);
  });
});

describe("EventPage", () => {
  test("shows the event's venue, on-sale status, section prices and its seat map", async () => {
    renderWithApi(<EventPage eventId={ON_SALE_EVENT} />);

    expect(await screen.findByRole("heading", { level: 1, name: "Arena Night" })).toBeTruthy();
    expect(document.body.textContent).toContain("Budapest Arena");
    expect(document.body.textContent).toContain("On sale now");
    expect(document.body.textContent).toContain("Starts May 20, 2027, 8:30 PM GMT+2");
    const prices = screen.getByRole("table", { name: "Prices per section" });
    expect(prices.textContent).toContain("Floor");
    expect(prices.textContent).toContain("€99.00");
    expect(prices.textContent).toContain("Balcony");
    expect(prices.textContent).toContain("€45.50");

    expect(
      await screen.findByRole("button", {
        name: "Section Floor, row A, seat 1, €99.00, available",
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Section Balcony, row A, seat 1, €45.50, sold" }),
    ).toBeTruthy();
  });

  test("on a Hungarian page the event, its prices and its seat map read in Hungarian", async () => {
    renderWithApi(<EventPage eventId={ON_SALE_EVENT} />, "hu");

    expect(await screen.findByRole("heading", { level: 1, name: "Arena Night" })).toBeTruthy();
    expect(document.body.textContent).toContain("Kezdés: 2027. máj. 20. 20:30 CEST");
    const prices = screen.getByRole("table", { name: "Árak szektoronként" });
    expect(prices.textContent).toContain(`99,00${NBSP}EUR`);
    expect(prices.textContent).toContain(`45,50${NBSP}EUR`);
    expect(
      await screen.findByRole("button", {
        name: `Szektor: Floor, sor: A, szék: 1, 99,00${NBSP}EUR, szabad`,
      }),
    ).toBeTruthy();
    expect(screen.getByRole("list", { name: "Jelmagyarázat" }).textContent).toBe(
      "SzabadKiválasztvaFoglaltEladva",
    );
    expect(screen.getByRole("button", { name: "Beállok a sorba" })).toBeTruthy();
    expect(englishOnScreen()).toEqual([]);
  });

  test("on a Hungarian page an unknown event says it was not found in Hungarian", async () => {
    renderWithApi(<EventPage eventId="00000000-0000-4000-8000-000000000000" />, "hu");

    expect((await screen.findByRole("alert")).textContent).toBe("Az esemény nem található.");
  });

  test("an unknown event says it was not found", async () => {
    renderWithApi(<EventPage eventId="00000000-0000-4000-8000-000000000000" />);

    expect((await screen.findByRole("alert")).textContent).toContain("Event not found");
  });
});
