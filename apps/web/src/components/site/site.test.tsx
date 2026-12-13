// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { createTRPCClient, httpLink } from "@trpc/client";
import superjson from "superjson";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Locale } from "@/i18n/routing";
import { TestIntlProvider } from "@/i18n/testing";
import type { AppRouter } from "@/server/routers/_app";
import { TRPCProvider } from "@/trpc/react";
import { SiteShell } from "./site-shell";

// The address bar is the browser's: the router hook reading it is the faked boundary.
const location = vi.hoisted(() => ({ pathname: "/en" as string | null }));
vi.mock("next/navigation", () => ({ usePathname: () => location.pathname }));

// The network is the other faked boundary: the header asks who the visitor is, a guest here.
async function guestApi(): Promise<Response> {
  const guest = { kind: "guest", sessionId: "a".repeat(32) };
  return Response.json({ result: { data: superjson.serialize(guest) } });
}

function renderShell(locale: Locale, pathname: string | null) {
  location.pathname = pathname;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const trpcClient = createTRPCClient<AppRouter>({
    links: [
      httpLink({ url: "http://localhost/api/trpc", transformer: superjson, fetch: guestApi }),
    ],
  });
  render(
    <TestIntlProvider locale={locale}>
      <QueryClientProvider client={queryClient}>
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          <SiteShell>
            <main>Page content</main>
          </SiteShell>
        </TRPCProvider>
      </QueryClientProvider>
    </TestIntlProvider>,
  );
  return screen.getByRole("banner");
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("SiteShell", () => {
  test("wraps the page in the shared header and footer", () => {
    const header = renderShell("en", "/en");

    expect(
      within(header).getByRole("link", { name: "TicketArena home" }).getAttribute("href"),
    ).toBe("/en");
    expect(within(header).getByRole("link", { name: "Events" }).getAttribute("href")).toBe(
      "/en/events",
    );
    expect(within(header).getByRole("group", { name: "Theme" })).toBeTruthy();
    // A sticky header is drawn mid-page over the content in full-page captures.
    expect(header.classList.contains("sticky")).toBe(false);

    expect(screen.getByRole("main").textContent).toBe("Page content");

    const footer = screen.getByRole("contentinfo");
    expect(footer.textContent).toContain("TicketArena");

    // The header comes before the page and the footer after it.
    const order = [header, screen.getByRole("main"), footer];
    for (let index = 1; index < order.length; index += 1) {
      const previous = order[index - 1];
      const current = order[index];
      if (previous === undefined || current === undefined) {
        throw new Error("missing landmark");
      }
      expect(previous.compareDocumentPosition(current) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    }
  });

  test("on a Hungarian page the header and footer read in Hungarian and keep the locale", () => {
    const header = renderShell("hu", "/hu/events");

    expect(
      within(header).getByRole("link", { name: "TicketArena kezdőlap" }).getAttribute("href"),
    ).toBe("/hu");
    const nav = within(header).getByRole("navigation", { name: "Főmenü" });
    expect(within(nav).getByRole("link", { name: "Események" }).getAttribute("href")).toBe(
      "/hu/events",
    );
    const theme = within(header).getByRole("group", { name: "Téma" });
    expect(
      within(theme)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Világos téma", "Sötét téma", "Rendszer szerinti téma"]);
    expect(screen.getByRole("contentinfo").textContent).toBe(
      "TicketArena: igazságos jegyértékesítés digitális váróteremmel.",
    );
  });
});

describe("account corner", () => {
  test("offers a guest sign-in and registration in the header, under the page's locale", async () => {
    const header = renderShell("hu", "/hu/events");

    const account = within(header).getByRole("navigation", { name: "Fiók" });
    expect(
      (await within(account).findByRole("link", { name: "Bejelentkezés" })).getAttribute("href"),
    ).toBe("/hu/sign-in");
    expect(within(account).getByRole("link", { name: "Regisztráció" }).getAttribute("href")).toBe(
      "/hu/register",
    );
  });
});

describe("language switch", () => {
  test.each([
    ["en", "/en", "Language", "Magyar", "/hu"],
    [
      "en",
      "/en/events/00000000-0000-4000-8000-000000000001",
      "Language",
      "Magyar",
      "/hu/events/00000000-0000-4000-8000-000000000001",
    ],
    [
      "hu",
      "/hu/orders/00000000-0000-4000-8000-000000000002",
      "Nyelv",
      "English",
      "/en/orders/00000000-0000-4000-8000-000000000002",
    ],
  ] as const)(
    "on a %s page at %s, the %s switch's %s opens the same page at %s",
    (locale, pathname, label, name, target) => {
      const header = renderShell(locale, pathname);

      const languages = within(header).getByRole("navigation", { name: label });
      const link = within(languages).getByRole("link", { name });
      expect(link.getAttribute("href")).toBe(target);
      expect(link.getAttribute("hreflang")).toBe(target.split("/")[1]);
    },
  );

  test("a page outside the locale routing (the admin pages) shows no switch", () => {
    const header = renderShell("en", "/admin");

    expect(within(header).queryByRole("navigation", { name: "Language" })).toBeNull();
    expect(within(header).getByRole("link", { name: "Events" })).toBeTruthy();
  });
});
