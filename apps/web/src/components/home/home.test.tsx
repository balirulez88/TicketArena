// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { createTRPCClient, httpLink } from "@trpc/client";
import { type ReactNode, useEffect } from "react";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Locale } from "@/i18n/routing";
import { TestIntlProvider } from "@/i18n/testing";
import type { AppRouter } from "@/server/routers/_app";
import { TRPCProvider, useTRPC } from "@/trpc/react";
import { FeaturedEvents } from "./featured-events";

const NOW = new Date("2027-03-01T12:00:00.000Z");

let sequence = 0;
let listCalls = 0;
/** The page's locale; English unless a test opens the Hungarian home page. */
let locale: Locale = "en";
function event(name: string, onSaleAt: string) {
  sequence += 1;
  const at = new Date(onSaleAt);
  return {
    id: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
    name,
    venueName: `${name} Hall`,
    startsAt: new Date(at.getTime() + 30 * 24 * 60 * 60_000),
    category: "CONCERT",
    city: "Budapest",
    timeZone: "Europe/Budapest",
    onSaleAt: at,
    queueOpensAt: new Date(at.getTime() - 30 * 60_000),
    queueClosesAt: new Date(at.getTime() + 2 * 60 * 60_000),
    demo: false,
  };
}

type ListedEvent = ReturnType<typeof event>;

/**
 * Answers `events.list` the way the API route does (one page), with the events `answer` gives at
 * request time; the network is the faked boundary. Returns the query client so a test can refetch.
 */
function renderWithApi(
  answer: () => Promise<readonly ListedEvent[]>,
  before?: ReactNode,
): QueryClient {
  const fakeApi = async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname !== "/api/trpc/events.list") {
      return Response.json({ error: superjson.serialize({ message: "unknown" }) }, { status: 404 });
    }
    listCalls += 1;
    const page = { items: await answer(), nextCursor: null };
    return Response.json({ result: { data: superjson.serialize(page) } });
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const trpcClient = createTRPCClient<AppRouter>({
    links: [httpLink({ url: "http://localhost/api/trpc", transformer: superjson, fetch: fakeApi })],
  });
  render(
    <TestIntlProvider locale={locale}>
      <QueryClientProvider client={queryClient}>
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          {before}
          <FeaturedEvents />
        </TRPCProvider>
      </QueryClientProvider>
    </TestIntlProvider>,
  );
  return queryClient;
}

function renderWithEvents(events: readonly ListedEvent[]) {
  renderWithApi(async () => events);
  return events;
}

/**
 * Moves the clock when the events arrive. Effects run in tree order, so placed before
 * FeaturedEvents this runs after its render and before its effects.
 */
function ClockStepOnData({ to }: { readonly to: Date }) {
  const trpc = useTRPC();
  const events = useQuery(trpc.events.list.queryOptions());
  useEffect(() => {
    if (events.data) {
      vi.setSystemTime(to);
    }
  }, [events.data, to]);
  return null;
}

/** Timers are faked too, but still advance with real time so the queries can settle. */
function fakeTimersFromNow() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function onSaleNow(name: string): Promise<boolean> {
  const card = await screen.findByRole("article", { name });
  return card.textContent?.includes("On sale now") ?? false;
}

beforeEach(() => {
  listCalls = 0;
  locale = "en";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function featuredNames(): Promise<string[]> {
  const region = await screen.findByRole("region", { name: "Featured events" });
  await within(region).findAllByRole("article");
  return within(region)
    .getAllByRole("article")
    .map((card) => card.getAttribute("aria-label") ?? "");
}

describe("FeaturedEvents", () => {
  test("shows at most three events, on sale ones (latest sale first) before the next upcoming", async () => {
    // Listed as events.list answers: by on-sale time, oldest first.
    renderWithEvents([
      event("Old Classic", "2027-01-01T10:00:00.000Z"),
      event("Arena Night", "2027-02-01T10:00:00.000Z"),
      event("Summer Gala", "2027-04-01T10:00:00.000Z"),
      event("Autumn Jazz", "2027-09-01T10:00:00.000Z"),
    ]);

    expect(await featuredNames()).toEqual(["Arena Night", "Old Classic", "Summer Gala"]);
  });

  test("fills up with the next events to go on sale when few are on sale", async () => {
    renderWithEvents([
      event("Summer Gala", "2027-04-01T10:00:00.000Z"),
      event("Autumn Jazz", "2027-09-01T10:00:00.000Z"),
    ]);

    expect(await featuredNames()).toEqual(["Summer Gala", "Autumn Jazz"]);
  });

  test("each featured event is a card linking to its page, with venue and on-sale status", async () => {
    const [arena] = renderWithEvents([event("Arena Night", "2027-02-01T10:00:00.000Z")]);

    const card = await screen.findByRole("article", { name: "Arena Night" });
    expect(within(card).getByRole("link", { name: "Arena Night" }).getAttribute("href")).toBe(
      `/en/events/${arena?.id}`,
    );
    expect(card.textContent).toContain("Arena Night Hall");
    expect(card.textContent).toContain("On sale now");
    expect(card.textContent).toContain("Feb 1, 2027");
  });

  test("a page left open moves a sale that just opened to the front, from the same data", async () => {
    fakeTimersFromNow();
    renderWithEvents([
      event("Old Classic", "2027-01-01T10:00:00.000Z"),
      event("Arena Night", "2027-02-01T10:00:00.000Z"),
      event("Spring Fair", "2027-02-15T10:00:00.000Z"),
      event("Fresh Drop", "2027-03-01T12:01:00.000Z"),
    ]);
    expect(await featuredNames()).toEqual(["Spring Fair", "Arena Night", "Old Classic"]);

    await advance(60_000);

    expect(await featuredNames()).toEqual(["Fresh Drop", "Spring Fair", "Arena Night"]);
    expect(await onSaleNow("Fresh Drop")).toBe(true);
    expect(listCalls).toBe(1);
  });

  test("a slow first answer is judged on the clock when it arrives", async () => {
    fakeTimersFromNow();
    const events = [
      event("Old Classic", "2027-01-01T10:00:00.000Z"),
      event("Arena Night", "2027-02-01T10:00:00.000Z"),
      event("Spring Fair", "2027-02-15T10:00:00.000Z"),
      event("Fresh Drop", "2027-03-01T12:01:00.000Z"),
    ];
    renderWithApi(() => new Promise((resolve) => setTimeout(() => resolve(events), 90_000)));

    await advance(90_000);

    expect(await featuredNames()).toEqual(["Fresh Drop", "Spring Fair", "Arena Night"]);
    expect(await onSaleNow("Fresh Drop")).toBe(true);
  });

  test("a sale opening between the render and its effect still moves to the front", async () => {
    fakeTimersFromNow();
    vi.setSystemTime(new Date("2027-03-01T12:00:59.999Z"));
    renderWithApi(
      async () => [
        event("Old Classic", "2027-01-01T10:00:00.000Z"),
        event("Arena Night", "2027-02-01T10:00:00.000Z"),
        event("Spring Fair", "2027-02-15T10:00:00.000Z"),
        event("Fresh Drop", "2027-03-01T12:01:00.000Z"),
      ],
      <ClockStepOnData to={new Date("2027-03-01T12:01:00.001Z")} />,
    );

    // The render saw 12:00:59.999 and left Fresh Drop out; only a wake-up can bring it in.
    await advance(10);

    expect(await featuredNames()).toEqual(["Fresh Drop", "Spring Fair", "Arena Night"]);
    expect(await onSaleNow("Fresh Drop")).toBe(true);
  });

  test("a changed answer refetched before or after a sale opens keeps the sale on time", async () => {
    fakeTimersFromNow();
    const old = [
      event("Old Classic", "2027-01-01T10:00:00.000Z"),
      event("Arena Night", "2027-02-01T10:00:00.000Z"),
      event("Spring Fair", "2027-02-15T10:00:00.000Z"),
    ];
    const freshDrop = event("Fresh Drop", "2027-03-01T12:01:00.000Z");
    const encore = event("Encore", "2027-03-01T12:02:00.000Z");
    const surprise = event("Surprise Show", "2027-03-01T12:01:15.000Z");
    let listed: readonly ListedEvent[] = [...old, freshDrop];
    const queryClient = renderWithApi(async () => listed);
    expect(await featuredNames()).toEqual(["Spring Fair", "Arena Night", "Old Classic"]);

    // 12:00:50, before Fresh Drop opens: the list changes.
    await advance(50_000);
    listed = [...old, freshDrop, encore];
    await act(() => queryClient.refetchQueries());
    await advance(10_000);
    expect(await featuredNames()).toEqual(["Fresh Drop", "Spring Fair", "Arena Night"]);

    // 12:01:30, after Surprise Show opened: it arrives already on sale.
    await advance(30_000);
    listed = [...old, freshDrop, surprise, encore];
    await act(() => queryClient.refetchQueries());
    expect(await featuredNames()).toEqual(["Surprise Show", "Fresh Drop", "Spring Fair"]);
    expect(await onSaleNow("Surprise Show")).toBe(true);

    await advance(30_000);
    expect(await featuredNames()).toEqual(["Encore", "Surprise Show", "Fresh Drop"]);
    expect(listCalls).toBe(3);
  });

  test("links to all events", async () => {
    renderWithEvents([event("Arena Night", "2027-02-01T10:00:00.000Z")]);

    expect((await screen.findByRole("link", { name: "All events" })).getAttribute("href")).toBe(
      "/en/events",
    );
  });

  test("with no events it says so and still links to all events", async () => {
    renderWithEvents([]);

    expect(await screen.findByText("No events yet.")).toBeTruthy();
    expect(screen.queryAllByRole("article")).toEqual([]);
    expect(screen.getByRole("link", { name: "All events" }).getAttribute("href")).toBe(
      "/en/events",
    );
  });
});

describe("FeaturedEvents in Hungarian", () => {
  beforeEach(() => {
    locale = "hu";
  });

  test("the featured events read in Hungarian, with Hungarian dates", async () => {
    renderWithEvents([
      event("Arena Night", "2027-02-01T10:00:00.000Z"),
      event("Summer Gala", "2027-04-01T10:00:00.000Z"),
    ]);

    const region = await screen.findByRole("region", { name: "Kiemelt események" });
    const arena = await within(region).findByRole("article", { name: "Arena Night" });
    expect(arena.textContent).toContain("Jegyek kaphatók");
    expect(arena.textContent).toContain("Jegyárusítás kezdete: 2027. febr. 1.");
    const gala = within(region).getByRole("article", { name: "Summer Gala" });
    expect(gala.textContent).toContain("Hamarosan");
    expect(gala.textContent).toContain("Jegyárusítás kezdete: 2027. ápr. 1.");
    expect(screen.getByRole("link", { name: "Összes esemény" }).getAttribute("href")).toBe(
      "/hu/events",
    );
  });

  test("with no events it says so in Hungarian", async () => {
    renderWithEvents([]);

    expect(await screen.findByText("Még nincs esemény.")).toBeTruthy();
  });

  test("a catalog that cannot be loaded says so in Hungarian", async () => {
    renderWithApi(async () => {
      throw new Error("network down");
    });

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Az eseményeket nem sikerült betölteni.",
    );
  });
});
