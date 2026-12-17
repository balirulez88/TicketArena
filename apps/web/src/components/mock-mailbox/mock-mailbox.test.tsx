// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, test } from "vitest";
import type { Locale } from "@/i18n/routing";
import { TestIntlProvider } from "@/i18n/testing";
import type { MockEmail } from "@/server/mock-mailbox";
import { MockMailboxList, MockMailboxUnlockForm } from "./mock-mailbox";

afterEach(cleanup);

const LINK = `/en/confirm-email?token=${"T".repeat(43)}`;

const confirmation: MockEmail = {
  id: "11111111-1111-4111-8111-111111111111",
  to: "alice@example.com",
  template: "email-verification",
  link: LINK,
  recordedAt: "2026-12-17T10:00:00.000Z",
};

const orderEmail: MockEmail = {
  id: "22222222-2222-4222-8222-222222222222",
  to: "bob@example.com",
  template: "order-confirmation",
  link: null,
  recordedAt: "2026-12-17T09:00:00.000Z",
};

function inLocale(locale: Locale, node: ReactNode) {
  return render(<TestIntlProvider locale={locale}>{node}</TestIntlProvider>);
}

describe("the mock mailbox unlock form", () => {
  test("posts the key and the page's locale to the unlock route", () => {
    inLocale("hu", <MockMailboxUnlockForm locale="hu" failed={false} />);

    const form = screen.getByRole("form", { name: "Postafiók megnyitása" });
    expect(form.getAttribute("action")).toBe("/api/mock-mailbox/unlock");
    expect(form.getAttribute("method")).toBe("post");
    expect(screen.getByLabelText("Postafiók kulcsa").getAttribute("name")).toBe("key");
    expect(form.querySelector('input[name="locale"]')?.getAttribute("value")).toBe("hu");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("says when the key was wrong", () => {
    inLocale("en", <MockMailboxUnlockForm locale="en" failed />);

    expect(screen.getByRole("alert").textContent).toBe("Wrong key. Try again.");
  });
});

describe("the mock mailbox list", () => {
  test("shows each recorded email with its recipient, and a confirmation email with its link", () => {
    inLocale("en", <MockMailboxList locale="en" emails={[confirmation, orderEmail]} />);

    const list = screen.getByRole("list", { name: "Recorded emails" });
    const [first, second] = within(list).getAllByRole("listitem");
    expect(first?.textContent).toContain("alice@example.com");
    expect(first?.textContent).toContain("email-verification");
    expect(
      within(first ?? list)
        .getByRole("link", { name: "Open the link" })
        .getAttribute("href"),
    ).toBe(LINK);
    expect(second?.textContent).toContain("bob@example.com");
    expect(within(second ?? list).queryByRole("link")).toBeNull();
  });

  test("says when nothing was recorded yet", () => {
    inLocale("hu", <MockMailboxList locale="hu" emails={[]} />);

    expect(screen.getByText("Még nincs rögzített levél.")).toBeTruthy();
  });
});
