import type { Page } from "@playwright/test";
import { capture, expect, sql, test } from "./support";

// The upcoming seeded event; each test puts its sale where it needs it.
const EVENT = "Midnight Symphony";
const ADMISSION_TIMEOUT = 60_000;
const PAYMENT_TIMEOUT = 60_000;
// An expired hold's seats show as available once the worker's sweeper (every 15 s) has run.
const RELEASE_TIMEOUT = 60_000;

/** Puts the event's sale `seconds` from now with its queue already open. */
function saleStartsIn(seconds: number): Promise<void> {
  return sql(
    `update events set "onSaleAt" = now() + make_interval(secs => $2),
       "queueOpensAt" = now() - interval '1 minute', "queueClosesAt" = now() + interval '2 hours'
     where name = $1`,
    [EVENT, seconds],
  );
}

function seat(page: Page, row: string, number: number, status?: string) {
  const tail = status === undefined ? "" : `.*, ${status}$`;
  return page.getByRole("button", {
    name: new RegExp(`^Section Floor, row ${row}, seat ${number},${tail}`),
  });
}

async function openEvent(page: Page): Promise<void> {
  await page.goto("/en/events");
  await page.getByRole("link", { name: EVENT }).click();
  await expect(page.getByRole("heading", { name: EVENT })).toBeVisible();
}

async function joinAndWaitForAdmission(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Join the queue" }).click();
  await expect(page.getByRole("status", { name: "Admission" })).toBeVisible({
    timeout: ADMISSION_TIMEOUT,
  });
}

async function holdSeat(page: Page, row: string, number: number): Promise<void> {
  await seat(page, row, number, "available").click();
  await page.getByRole("button", { name: "Hold 1 seat" }).click();
  await expect(page.getByRole("heading", { name: "Your seats are held" })).toBeVisible();
}

test("two buyers queue, one buys a seat the other then sees taken", async ({ buyer }) => {
  await saleStartsIn(20);
  const a = await buyer();
  const b = await buyer();

  await a.page.goto("/en/events");
  await expect(a.page.getByRole("link", { name: EVENT })).toBeVisible();
  await capture(a.page, "01-events", "event list, both events listed");

  await openEvent(a.page);
  await openEvent(b.page);
  for (const { page } of [a, b]) {
    await page.getByRole("button", { name: "Join the queue" }).click();
    await expect(page.getByRole("heading", { name: "You are in the queue" })).toBeVisible();
  }
  await expect(a.page.getByRole("region", { name: "Queue room" })).toContainText(/Position \d+/);
  await capture(a.page, "02-queued", "buyer A waiting in the queue before the sale starts");

  for (const { page } of [a, b]) {
    await expect(page.getByRole("status", { name: "Admission" })).toBeVisible({
      timeout: ADMISSION_TIMEOUT,
    });
  }
  await capture(a.page, "03-admitted", "buyer A admitted, seat map selectable");

  await holdSeat(a.page, "A", 1);
  await capture(a.page, "04-held", "buyer A holds Floor A1, countdown and checkout form");

  // Buyer B's map is live: A's seat turns unavailable without a reload.
  await expect(seat(b.page, "A", 1, "held")).toBeVisible();
  await capture(b.page, "05-other-buyer-sees-held", "buyer B sees Floor A1 held by someone else");

  await a.page.getByLabel("Email").fill("buyer-a@example.test");
  await a.page.getByRole("button", { name: "Place order" }).click();
  await expect(a.page.getByRole("region", { name: "Order status" })).toContainText(
    "Your order is confirmed.",
    { timeout: PAYMENT_TIMEOUT },
  );
  await capture(a.page, "06-confirmed", "buyer A's order confirmed after the mock payment");

  await expect(seat(b.page, "A", 1, "sold")).toBeVisible();
  await capture(b.page, "07-other-buyer-sees-sold", "buyer B sees Floor A1 sold");

  // A reload keeps B's place: the admission and the hold come back from the server.
  await holdSeat(b.page, "A", 2);
  await b.page.reload();
  await expect(b.page.getByRole("heading", { name: "Your seats are held" })).toBeVisible();
  await expect(b.page.getByRole("region", { name: "Your hold" })).toContainText(
    "Section Floor, row A, seat 2",
  );
  await capture(b.page, "08-hold-after-reload", "buyer B's hold restored after a reload");
});

test("an order placed after the hold expired is refused and the seats go back", async ({
  buyer,
}) => {
  await saleStartsIn(0);
  const c = await buyer();
  // The server refuses the late order (412, HOLD_EXPIRED), which the browser also logs; any other
  // failed request still fails the test.
  c.expectFailure({
    path: "/api/trpc/booking.placeOrder",
    status: 412,
    domainCode: "HOLD_EXPIRED",
  });
  await openEvent(c.page);
  await joinAndWaitForAdmission(c.page);
  await holdSeat(c.page, "C", 10);

  // Ten minutes pass on the server: the hold's deadline is moved into the past.
  await sql(
    `update holds set "holdExpiresAt" = now() - interval '1 second'
     where status = 'HELD' and id in (
       select s."holdId" from seats s
       join rows r on r.id = s."rowId"
       join events e on e.id = s."eventId"
       where e.name = $1 and r.label = 'C' and s.number = 10)`,
    [EVENT],
  );
  await c.page.getByLabel("Email").fill("buyer-c@example.test");
  await c.page.getByRole("button", { name: "Place order" }).click();
  await expect(c.page.getByRole("alert").filter({ hasText: "Your hold expired" })).toContainText(
    "Your hold expired before your order was placed",
  );
  await capture(
    c.page,
    "09-hold-expired",
    "late order refused, the buyer is asked to choose again",
  );

  // The seat went back: another buyer sees it available and can hold it.
  const d = await buyer();
  await openEvent(d.page);
  await joinAndWaitForAdmission(d.page);
  await expect(seat(d.page, "C", 10, "available")).toBeVisible({ timeout: RELEASE_TIMEOUT });
  await holdSeat(d.page, "C", 10);
  await expect(d.page.getByRole("region", { name: "Your hold" })).toContainText(
    "Section Floor, row C, seat 10",
  );
  await capture(d.page, "10-released-seat-held", "buyer D holds Floor C10 after C's hold expired");
});
