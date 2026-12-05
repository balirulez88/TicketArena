// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { SiteShell } from "./site-shell";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("SiteShell", () => {
  test("wraps the page in the shared header and footer", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    render(
      <SiteShell>
        <main>Page content</main>
      </SiteShell>,
    );

    const header = screen.getByRole("banner");
    expect(
      within(header).getByRole("link", { name: "TicketArena home" }).getAttribute("href"),
    ).toBe("/");
    expect(within(header).getByRole("link", { name: "Events" }).getAttribute("href")).toBe(
      "/events",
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
});
