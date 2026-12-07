import { capture, expect, test } from "./support";

// Read-only: other tests move sale times around, so this one never asserts which events are featured.
test("the home page shows featured events in light and in dark mode", async ({ buyer }) => {
  const { page } = await buyer();
  await page.emulateMedia({ colorScheme: "light" });
  const root = page.locator("html");

  await page.goto("/en");
  const featured = page.getByRole("region", { name: "Featured events" });
  await expect(featured.getByRole("article").first()).toBeVisible();
  await expect(page.getByRole("link", { name: "All events" })).toHaveAttribute(
    "href",
    "/en/events",
  );
  await expect(page.getByRole("banner").getByRole("link", { name: "Events" })).toBeVisible();
  await expect(page.getByRole("contentinfo")).toBeVisible();
  await expect(page.getByRole("button", { name: "System theme" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(root).not.toHaveClass(/\bdark\b/);
  await capture(page, "13-home-light", "home page, light system theme, featured event cards");

  await page.getByRole("button", { name: "Dark theme" }).click();
  await expect(root).toHaveClass(/\bdark\b/);
  // The choice is remembered by the browser, against the light system setting.
  await page.reload();
  await expect(featured.getByRole("article").first()).toBeVisible();
  await expect(root).toHaveClass(/\bdark\b/);
  await expect(page.getByRole("button", { name: "Dark theme" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await capture(page, "14-home-dark", "home page, dark theme chosen and kept after a reload");
});

test("a path without a locale opens in English, and the language switch keeps the page", async ({
  buyer,
}) => {
  const { page } = await buyer();
  const root = page.locator("html");

  await page.goto("/events?from=e2e");
  await expect(page).toHaveURL(/\/en\/events\?from=e2e$/);
  await expect(root).toHaveAttribute("lang", "en");

  // A link between public pages keeps the locale: the event card opens the English event page.
  await page.getByRole("article").first().getByRole("link").click();
  await expect(page).toHaveURL(/\/en\/events\/[^/]+$/);
  const event = new URL(page.url()).pathname.replace(/^\/en/, "");

  await page.getByRole("navigation", { name: "Language" }).getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`/hu${event}$`));
  await expect(root).toHaveAttribute("lang", "hu");
  await capture(page, "17-event-hu", "the same event page opened in Hungarian by the switch");

  await page.getByRole("banner").getByRole("link").first().click();
  await expect(page).toHaveURL(/\/hu$/);
  await expect(root).toHaveAttribute("lang", "hu");

  // An unknown locale is a page that does not exist, not an error.
  const unknown = await page.request.get("/de/events");
  expect(unknown.status()).toBe(404);

  // The admin pages stay outside the locale routing.
  const login = await page.request.get("/admin/login");
  expect(login.status()).toBe(200);
  expect(new URL(login.url()).pathname).toBe("/admin/login");
  const admin = await page.request.get("/admin");
  expect(new URL(admin.url()).pathname).toBe("/admin/login");
});
