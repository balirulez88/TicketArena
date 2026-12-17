import { envelopeSchema, userVerificationRequestedPayloadSchema } from "@ticketarena/contracts";
import type { PrismaClient } from "@ticketarena/db";
import { NextResponse } from "next/server";
import { isLocale, type Locale, routing } from "../i18n/routing";
import type { MockMailboxSettings } from "./env";
import { signHex, verifyHex } from "./identity/hmac";

/**
 * The mock mailbox (ticket 87): a development view of the emails the mock Notification service
 * recorded, with the confirmation links Identity put in their events. Like the live feed, it is a
 * read-only operator view across services. It hands out working links, so it is off unless
 * enabled, never on Vercel (`parseMockMailboxEnv`), and served only to a holder of its secret. It
 * is deliberately not behind the admin login, whose global 1-per-10 s limit would throttle E2E.
 */

export const MOCK_MAILBOX_KEY_HEADER = "x-mock-mailbox-key";
export const MOCK_MAILBOX_COOKIE = "ta_mock_mailbox";
export const MOCK_MAILBOX_PATH = "/mock-mailbox";

/** The newest emails shown; a development mailbox never needs paging. */
const MAILBOX_LIMIT = 100;
const CONFIRMATION_TEMPLATE = "email-verification";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One recorded email as the mailbox shows it; `link` is `null` for a mail that carries none. */
export interface MockEmail {
  readonly id: string;
  readonly to: string;
  readonly template: string;
  readonly link: string | null;
  readonly recordedAt: string;
}

export interface MockMailboxDeps {
  /** Read per request, so the route modules can be imported by a build without any settings. */
  readonly settings: () => MockMailboxSettings;
  readonly db: () => PrismaClient;
}

export type MockMailboxView =
  | { readonly kind: "disabled" }
  | { readonly kind: "locked" }
  | { readonly kind: "open"; readonly emails: readonly MockEmail[] };

// Purpose prefixes keep the key check and the cookie apart: neither value passes as the other.
const keyMessage = (key: string) => `ta_mock_mailbox_key:${key}`;
const COOKIE_MESSAGE = "ta_mock_mailbox_cookie";

/**
 * Compares a presented key with the secret in constant time: both are compared as HMACs through
 * `subtle.verify`, so neither the length nor a matching prefix leaks through timing.
 */
async function keyMatches(secret: string, presented: string): Promise<boolean> {
  return verifyHex(secret, keyMessage(presented), await signHex(secret, keyMessage(secret)));
}

/**
 * The cookie holds an HMAC of a fixed message under the secret, never the secret itself, so a
 * leaked cookie does not reveal the key the endpoint takes; rotating the secret voids it.
 */
function cookieMatches(secret: string, value: string | undefined): Promise<boolean> {
  return verifyHex(secret, COOKIE_MESSAGE, value ?? "");
}

const verificationEnvelope = envelopeSchema(userVerificationRequestedPayloadSchema);

/**
 * The newest recorded emails. The Notification service records who and which template, not the
 * body; a confirmation's link is in the identity outbox event the record came from
 * (`sourceEventId` is that event's id). An event already removed by retention leaves `link` null.
 */
async function recordedEmails(db: PrismaClient): Promise<MockEmail[]> {
  const records = await db.notification.findMany({
    where: { channel: "EMAIL" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: MAILBOX_LIMIT,
  });
  const confirmationEvents = records
    .filter((record) => record.template === CONFIRMATION_TEMPLATE)
    .map((record) => record.sourceEventId)
    // The outbox id column is a uuid: anything else could only fail the whole query.
    .filter((id) => UUID.test(id));
  const events =
    confirmationEvents.length === 0
      ? []
      : await db.identityOutboxEvent.findMany({ where: { id: { in: confirmationEvents } } });
  const links = new Map<string, string>();
  for (const event of events) {
    const envelope = verificationEnvelope.safeParse(event.payload);
    if (envelope.success) {
      links.set(event.id, envelope.data.payload.link);
    }
  }
  return records.map((record) => ({
    id: record.id,
    to: record.recipient,
    template: record.template,
    link: links.get(record.sourceEventId) ?? null,
    recordedAt: record.createdAt.toISOString(),
  }));
}

const notFound = () => new NextResponse(null, { status: 404 });

/** `GET /api/mock-mailbox`: the recorded emails as JSON, for the key in `x-mock-mailbox-key`. */
export function createMockMailboxEndpoint(
  deps: MockMailboxDeps,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const settings = deps.settings();
    if (!settings.enabled) {
      return notFound();
    }
    const presented = request.headers.get(MOCK_MAILBOX_KEY_HEADER);
    if (presented === null || !(await keyMatches(settings.secret, presented))) {
      return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
    }
    return NextResponse.json(
      { emails: await recordedEmails(deps.db()) },
      { headers: { "cache-control": "no-store" } },
    );
  };
}

// Strict: only this site's own pages may carry the cookie that opens the mailbox.
const cookieOptions = { httpOnly: true, secure: true, sameSite: "strict", path: "/" } as const;

/**
 * `POST /api/mock-mailbox/unlock` (form fields `key` and `locale`): a person enters the secret once
 * and the page opens with a cookie from then on. Always a 303 back to the page, so the browser
 * follows with a GET: with the cookie, or with `?error=invalid`.
 */
export function createMockMailboxUnlock(
  deps: Pick<MockMailboxDeps, "settings">,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const settings = deps.settings();
    if (!settings.enabled) {
      return notFound();
    }
    const form = await request.formData().catch(() => undefined);
    const key = form?.get("key");
    const requestedLocale = form?.get("locale");
    const locale: Locale =
      typeof requestedLocale === "string" && isLocale(requestedLocale)
        ? requestedLocale
        : routing.defaultLocale;
    const page = new URL(`/${locale}${MOCK_MAILBOX_PATH}`, request.url);
    if (typeof key !== "string" || !(await keyMatches(settings.secret, key))) {
      page.searchParams.set("error", "invalid");
      return NextResponse.redirect(page, 303);
    }
    const response = NextResponse.redirect(page, 303);
    response.cookies.set(
      MOCK_MAILBOX_COOKIE,
      await signHex(settings.secret, COOKIE_MESSAGE),
      cookieOptions,
    );
    return response;
  };
}

/** What the mailbox page shows for the browser's mailbox cookie. */
export async function openMockMailbox(
  deps: MockMailboxDeps,
  cookie: string | undefined,
): Promise<MockMailboxView> {
  const settings = deps.settings();
  if (!settings.enabled) {
    return { kind: "disabled" };
  }
  if (!(await cookieMatches(settings.secret, cookie))) {
    return { kind: "locked" };
  }
  return { kind: "open", emails: await recordedEmails(deps.db()) };
}
