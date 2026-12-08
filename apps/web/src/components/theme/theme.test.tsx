// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TestIntlProvider } from "@/i18n/testing";
import { ThemeProvider } from "./theme-provider";
import { ThemeSwitch } from "./theme-switch";

/** The operating system's colour scheme is a system boundary: faked through `matchMedia`. */
function systemPrefers(scheme: "light" | "dark") {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(prefers-color-scheme: dark)" && scheme === "dark",
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }));
}

function renderSwitch() {
  return render(
    <TestIntlProvider>
      <ThemeProvider>
        <ThemeSwitch />
      </ThemeProvider>
    </TestIntlProvider>,
  );
}

function rootIsDark(): boolean {
  return document.documentElement.classList.contains("dark");
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.documentElement.className = "";
  document.documentElement.removeAttribute("style");
});

describe("ThemeSwitch", () => {
  test("without a choice the system preference applies", async () => {
    systemPrefers("dark");
    renderSwitch();

    const system = await screen.findByRole("button", { name: "System theme" });
    expect(system.getAttribute("aria-pressed")).toBe("true");
    expect(rootIsDark()).toBe(true);
  });

  test("a light system without a choice leaves the root light", async () => {
    systemPrefers("light");
    renderSwitch();

    await screen.findByRole("button", { name: "System theme", pressed: true });
    expect(rootIsDark()).toBe(false);
  });

  test("dark puts the dark class on the document root and light removes it", async () => {
    systemPrefers("light");
    const user = userEvent.setup();
    renderSwitch();

    await user.click(screen.getByRole("button", { name: "Dark theme" }));
    expect(rootIsDark()).toBe(true);
    expect(screen.getByRole("button", { name: "Dark theme" }).getAttribute("aria-pressed")).toBe(
      "true",
    );

    await user.click(screen.getByRole("button", { name: "Light theme" }));
    expect(rootIsDark()).toBe(false);
  });

  test("the choice survives a reload, even against the system preference", async () => {
    systemPrefers("light");
    const user = userEvent.setup();
    const first = renderSwitch();
    await user.click(screen.getByRole("button", { name: "Dark theme" }));
    first.unmount();
    document.documentElement.className = "";

    renderSwitch();

    expect(await screen.findByRole("button", { name: "Dark theme", pressed: true })).toBeTruthy();
    expect(rootIsDark()).toBe(true);
  });

  test("choosing system again follows the system preference", async () => {
    systemPrefers("dark");
    localStorage.setItem("theme", "light");
    const user = userEvent.setup();
    renderSwitch();
    await screen.findByRole("button", { name: "Light theme", pressed: true });
    expect(rootIsDark()).toBe(false);

    await user.click(screen.getByRole("button", { name: "System theme" }));
    expect(rootIsDark()).toBe(true);
  });
});
