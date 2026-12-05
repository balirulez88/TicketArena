import { capture, expect, test } from "./support";

// Read-only: other tests move sale times around, so this one never asserts which events are featured.
test("the home page shows featured events in light and in dark mode", async ({ buyer }) => {
  const { page } = await buyer();
  await page.emulateMedia({ colorScheme: "light" });
  const root = page.locator("html");

  await page.goto("/");
  const featured = page.getByRole("region", { name: "Featured events" });
  await expect(featured.getByRole("article").first()).toBeVisible();
  await expect(page.getByRole("link", { name: "All events" })).toHaveAttribute("href", "/events");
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
