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

async function openEventAndGetAdmitted(page: Page): Promise<void> {
  await page.goto("/events");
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

  expect(forbidden, "seats.map requests or reloads of the second browser").toEqual([]);
  await capture(
    watcher.page,
    "12-live-seat-held",
    "second buyer, no reload: Stalls B5 now shows as held by the first buyer",
  );
});
