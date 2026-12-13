import { z } from "zod";
import { inStorableYears } from "./storable-date";

/** Where a page of `events.list` ends: the last event's `(startsAt, id)`, the list's order. */
export interface EventCursor {
  readonly startsAt: Date;
  readonly id: string;
}

// Both halves are needed: many events can share a start, and only the id orders them.
const payload = z.tuple([z.iso.datetime().refine(inStorableYears), z.uuid()]);

/** Opaque to clients (base64url of JSON), so its layout can change without an API change. */
export function encodeEventCursor(cursor: EventCursor): string {
  return Buffer.from(JSON.stringify([cursor.startsAt.toISOString(), cursor.id])).toString(
    "base64url",
  );
}

/** The cursor `value` encodes, or `undefined` when it is not one `encodeEventCursor` made. */
export function decodeEventCursor(value: string): EventCursor | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  const parsed = payload.safeParse(raw);
  return parsed.success ? { startsAt: new Date(parsed.data[0]), id: parsed.data[1] } : undefined;
}
