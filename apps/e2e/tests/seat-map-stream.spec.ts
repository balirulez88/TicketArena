import type { Page } from "@playwright/test";
import { capture, expect, sql, test } from "./support";

// An event no other test uses, so neither its seats nor its sale times collide with theirs.
const EVENT = "Riverside Jazz Night";
const ADMISSION_TIMEOUT = 60_000;

function seat(page: Page, status: string) {
  return page.getByRole("button", {
    name: new RegExp(`^Section Stalls, row B, seat 5,.*, ${status}$`),
  });
}

const SEAT_TRANSITION = "background-color, border-color, color, opacity, transform";

/** Checks the transition the browser computed, so a lost CSS rule fails, not just the attribute. */
async function expectSeatTransition(
  page: Page,
  status: string,
  property: string,
  duration: string,
) {
  await expect(seat(page, status)).toHaveCSS("transition-property", property);
  await expect(seat(page, status)).toHaveCSS("transition-duration", duration);
}

/**
 * Waits for the page's running CSS transitions to end. Seats and the theme toggle fade their colours
 * over 250 ms, so a screenshot taken right after the theme class flips catches them half-way.
 * Only transitions: an endless animation (a spinner) would never settle. A string, because this
 * package compiles without the DOM types.
 */
async function transitionsSettled(page: Page): Promise<void> {
  await page.evaluate(
    "Promise.allSettled(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished))",
  );
}

async function openEventAndGetAdmitted(page: Page): Promise<void> {
  await page.goto("/en/events");
  await page.getByRole("link", { name: EVENT }).click();
  await page.getByRole("button", { name: "Join the queue" }).click();
  await expect(page.getByRole("status", { name: "Admission" })).toBeVisible({
    timeout: ADMISSION_TIMEOUT,
  });
}

/** Resolves once the page received a seat map over its stream; call it before the page opens one. */
async function firstStreamedSeatMap(page: Page): Promise<{ readonly received: Promise<void> }> {
  const devtools = await page.context().newCDPSession(page);
  await devtools.send("Network.enable");
  const received = new Promise<void>((resolve) => {
    devtools.on("Network.eventSourceMessageReceived", ({ eventName }) => {
      if (eventName === "seat-map") {
        resolve();
      }
    });
  });
  return { received };
}

test("a seat held in one browser shows as held in another over the live stream", async ({
  buyer,
}) => {
  await sql(
    `update events set "onSaleAt" = now(), "queueOpensAt" = now() - interval '1 minute',
       "queueClosesAt" = now() + interval '2 hours'
     where name = $1`,
    [EVENT],
  );
  const holder = await buyer();
  const watcher = await buyer();
  const stream = await firstStreamedSeatMap(watcher.page);
  await openEventAndGetAdmitted(holder.page);
  await openEventAndGetAdmitted(watcher.page);
  await stream.received;
  await expect(seat(watcher.page, "available")).toBeVisible();
  await capture(
    watcher.page,
    "11-live-seat-available",
    "second buyer, admitted: Stalls B5 is available before the first buyer holds it",
  );

  // Batched tRPC calls name every procedure in the URL. A reload would be a navigation request.
  const forbidden: string[] = [];
  watcher.page.on("request", (request) => {
    if (request.url().includes("seats.map") || request.isNavigationRequest()) {
      forbidden.push(request.url());
    }
  });
  await seat(holder.page, "available").click();
  await holder.page.getByRole("button", { name: "Hold 1 seat" }).click();
  await expect(holder.page.getByRole("heading", { name: "Your seats are held" })).toBeVisible();
  await expect(seat(watcher.page, "held")).toBeVisible();
  await expectSeatTransition(watcher.page, "held", SEAT_TRANSITION, "0.25s");

  expect(forbidden, "seats.map requests or reloads of the second browser").toEqual([]);
  await capture(
    watcher.page,
    "12-live-seat-held",
    "second buyer, no reload: Stalls B5 now shows as held by the first buyer",
  );

  // The drawn map after the live change, in both themes: the held seat keys its look on data-status.
  const root = watcher.page.locator("html");
  await expect(seat(watcher.page, "held")).toHaveAttribute("data-status", "held");
  await expect(watcher.page.getByRole("group", { name: "Section Stalls" })).toBeVisible();
  await watcher.page.getByRole("button", { name: "Light theme" }).click();
  await expect(root).not.toHaveClass(/\bdark\b/);
  await transitionsSettled(watcher.page);
  await capture(
    watcher.page,
    "15-seat-map-light",
    "second buyer, light theme: the drawn seat map with Stalls B5 held over the live stream",
  );
  await watcher.page.getByRole("button", { name: "Dark theme" }).click();
  await expect(root).toHaveClass(/\bdark\b/);
  await expect(seat(watcher.page, "held")).toHaveAttribute("data-status", "held");
  await transitionsSettled(watcher.page);
  await capture(
    watcher.page,
    "16-seat-map-dark",
    "second buyer, dark theme: the drawn seat map with Stalls B5 held over the live stream",
  );

  // With reduced motion the release over the stream changes the seat at once; without it, it glides.
  await watcher.page.emulateMedia({ reducedMotion: "reduce" });
  await holder.page.getByRole("button", { name: "Release seats" }).click();
  await expect(seat(watcher.page, "available")).toBeVisible();
  await expectSeatTransition(watcher.page, "available", "none", "0s");
  await watcher.page.emulateMedia({ reducedMotion: "no-preference" });
  await expectSeatTransition(watcher.page, "available", SEAT_TRANSITION, "0.25s");
  expect(forbidden, "seats.map requests or reloads of the second browser").toEqual([]);
});
