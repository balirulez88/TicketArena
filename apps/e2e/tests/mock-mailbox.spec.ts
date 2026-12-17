import { randomUUID } from "node:crypto";
import { capture, expect, test } from "./support";

// Ticket 87: the run's web app serves the mock mailbox (run.mjs passes MOCK_MAILBOX_ENABLED and a
// throwaway MOCK_MAILBOX_SECRET), and the worker's mock Notification service records the email.

function mailboxSecret(): string {
  const secret = process.env["MOCK_MAILBOX_SECRET"];
  if (secret === undefined || secret === "") {
    throw new Error("MOCK_MAILBOX_SECRET is not set; run the suite through `pnpm verify:e2e`");
  }
  return secret;
}

interface MailboxEmail {
  readonly to: string;
  readonly link: string | null;
}

test("a new user's confirmation link arrives in the mock mailbox and confirms the address", async ({
  buyer,
}) => {
  const secret = mailboxSecret();
  const { page } = await buyer();
  const email = `e2e-${randomUUID()}@example.com`;

  await page.goto("/en/register");
  const form = page.getByRole("form", { name: "Create an account" });
  await form.getByLabel("Email").fill(email);
  await form.getByLabel("Password", { exact: true }).fill("correct horse battery staple");
  await form.getByRole("button", { name: "Register" }).click();
  await expect(
    page.getByText(`Confirm your email address: we sent a link to ${email}.`),
  ).toBeVisible();

  // The mail travels through the identity outbox, the relay and the Notification consumer, so the
  // endpoint is read until it lists it.
  let link = "";
  await expect
    .poll(
      async () => {
        const response = await page.request.get("/api/mock-mailbox", {
          headers: { "x-mock-mailbox-key": secret },
        });
        if (!response.ok()) {
          return `HTTP ${response.status()}`;
        }
        const { emails } = (await response.json()) as { emails: MailboxEmail[] };
        link = emails.find((mail) => mail.to === email)?.link ?? "";
        return link;
      },
      { timeout: 30_000 },
    )
    .toMatch(/^\/en\/confirm-email\?token=[A-Za-z0-9_-]{43}$/);

  // A person opens the same mailbox with the secret entered once in its form.
  await page.goto("/en/mock-mailbox");
  await page.getByLabel("Mailbox key").fill(secret);
  await page.getByRole("button", { name: "Open the mailbox" }).click();
  const mail = page
    .getByRole("list", { name: "Recorded emails" })
    .getByRole("listitem")
    .filter({ hasText: email });
  await expect(mail.getByRole("link", { name: "Open the link" })).toHaveAttribute("href", link);
  await capture(
    page,
    "19-mock-mailbox",
    "mock mailbox opened with its key, the confirmation email",
  );

  await mail.getByRole("link", { name: "Open the link" }).click();
  await expect(page.getByText("Your email address is confirmed.")).toBeVisible();
});
