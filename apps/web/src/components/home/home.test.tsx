// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { createTRPCClient, httpLink } from "@trpc/client";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AppRouter } from "@/server/routers/_app";
import { TRPCProvider } from "@/trpc/react";
import { FeaturedEvents } from "./featured-events";

const NOW = new Date("2027-03-01T12:00:00.000Z");

let sequence = 0;
let listCalls = 0;
function event(name: string, onSaleAt: string) {
  sequence += 1;
  const at = new Date(onSaleAt);
  return {
    id: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
    name,
    venueName: `${name} Hall`,
    onSaleAt: at,
    queueOpensAt: new Date(at.getTime() - 30 * 60_000),
    queueClosesAt: new Date(at.getTime() + 2 * 60 * 60_000),
    demo: false,
  };
}

/** Answers `events.list` the way the API route does; the network is the faked boundary. */
function renderWithEvents(events: readonly ReturnType<typeof event>[]) {
  const fakeApi = async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname !== "/api/trpc/events.list") {
      return Response.json({ error: superjson.serialize({ message: "unknown" }) }, { status: 404 });
    }
    listCalls += 1;
    return Response.json({ result: { data: superjson.serialize(events) } });
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const trpcClient = createTRPCClient<AppRouter>({
    links: [httpLink({ url: "http://localhost/api/trpc", transformer: superjson, fetch: fakeApi })],
  });
  render(
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <FeaturedEvents />
      </TRPCProvider>
    </QueryClientProvider>,
  );
  return events;
}

beforeEach(() => {
  listCalls = 0;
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
      `/events/${arena?.id}`,
    );
    expect(card.textContent).toContain("Arena Night Hall");
    expect(card.textContent).toContain("On sale now");
    expect(card.textContent).toContain("Feb 1, 2027");
  });

  test("a page left open moves a sale that just opened to the front, from the same data", async () => {
    // Timers are faked too, but still advance with real time so the queries can settle.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    vi.setSystemTime(NOW);
    renderWithEvents([
      event("Old Classic", "2027-01-01T10:00:00.000Z"),
      event("Arena Night", "2027-02-01T10:00:00.000Z"),
      event("Spring Fair", "2027-02-15T10:00:00.000Z"),
      event("Fresh Drop", "2027-03-01T12:01:00.000Z"),
    ]);
    expect(await featuredNames()).toEqual(["Spring Fair", "Arena Night", "Old Classic"]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(await featuredNames()).toEqual(["Fresh Drop", "Spring Fair", "Arena Night"]);
    expect(screen.getByRole("article", { name: "Fresh Drop" }).textContent).toContain(
      "On sale now",
    );
    expect(listCalls).toBe(1);
  });

  test("links to all events", async () => {
    renderWithEvents([event("Arena Night", "2027-02-01T10:00:00.000Z")]);

    expect((await screen.findByRole("link", { name: "All events" })).getAttribute("href")).toBe(
      "/events",
    );
  });

  test("with no events it says so and still links to all events", async () => {
    renderWithEvents([]);

    expect(await screen.findByText("No events yet.")).toBeTruthy();
    expect(screen.queryAllByRole("article")).toEqual([]);
    expect(screen.getByRole("link", { name: "All events" }).getAttribute("href")).toBe("/events");
  });
});
