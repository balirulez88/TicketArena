import { randomUUID } from "node:crypto";
import { silentLogger } from "@ticketarena/contracts";
import { setupTestDatabase } from "@ticketarena/test-infra";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { MockMailboxSettings } from "./env";
import { issueConfirmation } from "./identity/email-confirmation";
import { createPasswordService } from "./identity/password-reset";
import {
  createMockMailboxEndpoint,
  createMockMailboxUnlock,
  MOCK_MAILBOX_COOKIE,
  MOCK_MAILBOX_KEY_HEADER,
  openMockMailbox,
} from "./mock-mailbox";
import { noAccountLimits } from "./testing/account-limits";
import { deliverResetRequests } from "./testing/reset-requests";
import { lazyBooking } from "./trpc";

// Seam 1: the mock mailbox's data endpoint, its unlock form and what its page shows, on a real
// Postgres. A confirmation email is recorded as the two services really write it: Identity's
// `issueConfirmation` puts the link in the identity outbox, and the row the Notification service
// records for that event is inserted as its consumer would (another process, not under test here).

const SECRET = "m".repeat(32);
const ON: MockMailboxSettings = { enabled: true, secret: SECRET };
const OFF: MockMailboxSettings = { enabled: false };
const ORIGIN = "https://ticketarena.example";

const database = setupTestDatabase();
const booking = lazyBooking(() => ({ DATABASE_URL: database.url, DATABASE_DRIVER: "pg" }));
const db = () => booking.db();

afterAll(async () => {
  await booking.db().$disconnect();
});

interface RecordedConfirmation {
  readonly email: string;
  readonly link: string;
}

/** Registers a user's confirmation mail and the Notification service's record of it. */
async function recordConfirmation(): Promise<RecordedConfirmation> {
  const userId = randomUUID();
  const email = `buyer-${userId}@example.com`;
  const now = new Date();
  await db().user.create({ data: { id: userId, email, passwordHash: "unused", createdAt: now } });
  await db().$transaction((tx) => issueConfirmation(tx, { userId, email, locale: "hu", now }));
  const event = await db().identityOutboxEvent.findFirstOrThrow({ where: { aggregateId: userId } });
  await db().notification.create({
    data: {
      id: randomUUID(),
      sourceEventId: event.id,
      dedupeKey: `event:${event.id}`,
      channel: "EMAIL",
      recipient: email,
      template: "email-verification",
      status: "SENT",
      createdAt: now,
      sentAt: now,
    },
  });
  const link = (event.payload as { payload: { link: string } }).payload.link;
  return { email, link };
}

/** Requests a password reset for a new user and records the Notification service's mail for it. */
async function recordPasswordReset(): Promise<RecordedConfirmation> {
  const userId = randomUUID();
  const email = `buyer-${userId}@example.com`;
  const now = new Date();
  await db().user.create({ data: { id: userId, email, passwordHash: "unused", createdAt: now } });
  await createPasswordService({
    db,
    now: () => now,
    databaseClock: async () => now,
    logger: silentLogger,
    limits: noAccountLimits,
  }).requestReset(email, "en");
  await deliverResetRequests(db, email, async () => now);
  const event = await db().identityOutboxEvent.findFirstOrThrow({ where: { aggregateId: userId } });
  await db().notification.create({
    data: {
      id: randomUUID(),
      sourceEventId: event.id,
      dedupeKey: `event:${event.id}`,
      channel: "EMAIL",
      recipient: email,
      template: "password-reset",
      status: "SENT",
      createdAt: now,
      sentAt: now,
    },
  });
  const link = (event.payload as { payload: { link: string } }).payload.link;
  return { email, link };
}

/** An order email the Notification service recorded: it carries no link. */
async function recordOrderEmail(): Promise<string> {
  const email = `buyer-${randomUUID()}@example.com`;
  await db().notification.create({
    data: {
      id: randomUUID(),
      sourceEventId: randomUUID(),
      dedupeKey: `event:${randomUUID()}`,
      channel: "EMAIL",
      recipient: email,
      template: "order-confirmation",
      createdAt: new Date(),
    },
  });
  return email;
}

let confirmation: RecordedConfirmation;
let passwordReset: RecordedConfirmation;
let orderEmail: string;

beforeAll(async () => {
  confirmation = await recordConfirmation();
  passwordReset = await recordPasswordReset();
  orderEmail = await recordOrderEmail();
});

function read(settings: MockMailboxSettings, key?: string): Promise<Response> {
  const headers: Record<string, string> =
    key === undefined ? {} : { [MOCK_MAILBOX_KEY_HEADER]: key };
  return createMockMailboxEndpoint({ settings: () => settings, db })(
    new Request(`${ORIGIN}/api/mock-mailbox`, { headers }),
  );
}

function unlock(
  settings: MockMailboxSettings,
  key: string,
  locale = "en",
  url = `${ORIGIN}/api/mock-mailbox/unlock`,
): Promise<Response> {
  const body = new FormData();
  body.set("key", key);
  body.set("locale", locale);
  return createMockMailboxUnlock({ settings: () => settings })(
    new Request(url, { method: "POST", body }),
  );
}

/** The mailbox cookie's value from a response's `Set-Cookie`, or `undefined`. */
function mailboxCookie(response: Response): string | undefined {
  const header = response.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith(`${MOCK_MAILBOX_COOKIE}=`));
  return header?.split(";")[0]?.slice(MOCK_MAILBOX_COOKIE.length + 1);
}

describe("with the mock mailbox switched off", () => {
  test.each([
    ["without a secret", undefined],
    ["with the secret", SECRET],
  ])("the endpoint answers 404 %s", async (_case, key) => {
    const response = await read(OFF, key);

    expect(response.status).toBe(404);
  });

  test("the unlock form answers 404 and sets no cookie, even for the secret", async () => {
    const response = await unlock(OFF, SECRET);

    expect(response.status).toBe(404);
    expect(mailboxCookie(response)).toBeUndefined();
  });

  test.each([
    ["without a cookie", undefined],
    ["with a cookie", "anything"],
  ])("the page is not found %s", async (_case, cookie) => {
    await expect(openMockMailbox({ settings: () => OFF, db }, cookie)).resolves.toEqual({
      kind: "disabled",
    });
  });
});

describe("the mock mailbox endpoint, switched on", () => {
  test.each([
    ["without the secret", undefined],
    ["with a wrong secret", "x".repeat(32)],
    ["with an empty secret", ""],
  ])("refuses a request %s with 401 and lists nothing", async (_case, key) => {
    const response = await read(ON, key);

    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain(confirmation.email);
  });

  test("with the secret in the x-mock-mailbox-key header, lists the recorded emails and the confirmation link", async () => {
    const response = await read(ON, SECRET);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { emails } = (await response.json()) as {
      emails: { to: string; template: string; link: string | null; recordedAt: string }[];
    };
    expect(emails).toContainEqual(
      expect.objectContaining({
        to: confirmation.email,
        template: "email-verification",
        link: confirmation.link,
      }),
    );
    expect(confirmation.link).toMatch(/^\/hu\/confirm-email\?token=[A-Za-z0-9_-]{43}$/);
    expect(emails).toContainEqual(
      expect.objectContaining({ to: orderEmail, template: "order-confirmation", link: null }),
    );
  });

  test("lists a password reset email with its reset link", async () => {
    const response = await read(ON, SECRET);

    const { emails } = (await response.json()) as {
      emails: { to: string; template: string; link: string | null }[];
    };
    expect(emails).toContainEqual(
      expect.objectContaining({
        to: passwordReset.email,
        template: "password-reset",
        link: passwordReset.link,
      }),
    );
    expect(passwordReset.link).toMatch(/^\/en\/reset-password\?token=[A-Za-z0-9_-]{43}$/);
  });
});

describe("the mock mailbox page, switched on", () => {
  test("is locked without a cookie or with a wrong one", async () => {
    const deps = { settings: () => ON, db };

    await expect(openMockMailbox(deps, undefined)).resolves.toEqual({ kind: "locked" });
    await expect(openMockMailbox(deps, "0".repeat(64))).resolves.toEqual({ kind: "locked" });
    await expect(openMockMailbox(deps, SECRET)).resolves.toEqual({ kind: "locked" });
  });

  test("a wrong secret in the form goes back to the page with an error and sets no cookie", async () => {
    const response = await unlock(ON, "wrong secret, wrong secret, wrong", "hu");

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/hu/mock-mailbox?error=invalid");
    expect(mailboxCookie(response)).toBeUndefined();
  });

  test("the right secret sets an httpOnly cookie, without the secret in it, that opens the page with the confirmation link", async () => {
    const response = await unlock(ON, SECRET, "hu");

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/hu/mock-mailbox");
    const header = response.headers.get("set-cookie") ?? "";
    expect(header).toMatch(/HttpOnly/i);
    expect(header).toMatch(/Secure/i);
    expect(header).toMatch(/SameSite=Strict/i);
    expect(header).not.toContain(SECRET);

    const opened = await openMockMailbox({ settings: () => ON, db }, mailboxCookie(response));

    expect(opened).toMatchObject({
      kind: "open",
      emails: expect.arrayContaining([
        expect.objectContaining({ to: confirmation.email, link: confirmation.link }),
      ]),
    });
  });

  test("an unknown locale in the form falls back to English", async () => {
    const response = await unlock(ON, SECRET, "xx");

    expect(response.headers.get("location")).toBe("/en/mock-mailbox");
  });

  test("a cookie issued under another secret does not open the page", async () => {
    const other = await unlock({ enabled: true, secret: "o".repeat(32) }, "o".repeat(32));

    await expect(
      openMockMailbox({ settings: () => ON, db }, mailboxCookie(other)),
    ).resolves.toEqual({ kind: "locked" });
  });
});

// The local stack's Next.js listens on 0.0.0.0:3000 while the browser opens 127.0.0.1 on the
// published WEB_PORT, and Next.js builds a route's `request.url` from its own address. An absolute
// redirect would send the browser to the server's address, where the cookie it was just given does
// not apply; a relative one stays on the address the browser used.
describe("the unlock form behind a published port", () => {
  const SERVER_URL = "http://0.0.0.0:3000/api/mock-mailbox/unlock";

  test.each([
    ["the right key", SECRET, "/en/mock-mailbox"],
    ["a wrong key", "w".repeat(32), "/en/mock-mailbox?error=invalid"],
  ])(
    "with %s, redirects to a relative Location, not the server's address",
    async (_case, key, location) => {
      const response = await unlock(ON, key, "en", SERVER_URL);

      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(location);
    },
  );
});

describe("one key format for the header and the form", () => {
  // Every visible ASCII character: the whole format, which a header carries unchanged.
  const PUNCTUATED = "!\"#$%&'()*+,-./0123456789:;<=>?@AZ[\\]^_`az{|}~";
  const PUNCTUATED_ON: MockMailboxSettings = { enabled: true, secret: PUNCTUATED };

  test("a key of every visible ASCII character opens the endpoint and, through the form, the page", async () => {
    expect((await read(PUNCTUATED_ON, PUNCTUATED)).status).toBe(200);

    const unlocked = await unlock(PUNCTUATED_ON, PUNCTUATED);

    expect(unlocked.headers.get("location")).toBe("/en/mock-mailbox");
    await expect(
      openMockMailbox({ settings: () => PUNCTUATED_ON, db }, mailboxCookie(unlocked)),
    ).resolves.toMatchObject({ kind: "open" });
  });

  test.each([
    ["non-ASCII letters", "\u00e9".repeat(32)],
    ["too short", SECRET.slice(1)],
    ["too long", "m".repeat(257)],
  ])("the endpoint refuses a key that is %s with 401", async (_case, key) => {
    const response = await read(ON, key);

    expect(response.status).toBe(401);
  });

  test.each([
    ["surrounded by spaces", ` ${SECRET} `],
    ["with a tab", `${SECRET}\t`],
    ["non-ASCII", "\u00e9".repeat(32)],
    ["too long", "m".repeat(257)],
  ])("the form refuses a key %s and sets no cookie", async (_case, key) => {
    const response = await unlock(ON, key);

    expect(response.headers.get("location")).toBe("/en/mock-mailbox?error=invalid");
    expect(mailboxCookie(response)).toBeUndefined();
  });

  test.each([
    ["the secret itself", SECRET],
    ["a hex value of the wrong length", "ab".repeat(31)],
    ["uppercase hex", "AB".repeat(32)],
  ])("the page stays locked with a cookie that is %s", async (_case, cookie) => {
    await expect(openMockMailbox({ settings: () => ON, db }, cookie)).resolves.toEqual({
      kind: "locked",
    });
  });
});
