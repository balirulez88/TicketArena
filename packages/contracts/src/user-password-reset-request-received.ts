import { z } from "zod";

/**
 * `true` when Postgres `jsonb` can store the text: it holds no NUL character and no lone UTF-16
 * surrogate (iterating by code point yields an unpaired surrogate as its own code point).
 */
export function isJsonbStorableText(text: string): boolean {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code === 0 || (code >= 0xd800 && code <= 0xdfff)) {
      return false;
    }
  }
  return true;
}

/**
 * `pg_current_snapshot()` as text: `xmin:xmax:xip,…`, every id a 64-bit transaction id (`xid8`) of at
 * most 20 digits. The consumer hands it back to Postgres (`::pg_snapshot`), which checks it again.
 */
const PG_SNAPSHOT_TEXT = /^\d{1,20}:\d{1,20}:(\d{1,20}(,\d{1,20})*)?$/;

/**
 * Room for `xmin`, `xmax` and 4,096 running transactions of 20 digits each, far more than the
 * `max_connections` of any database this runs on, and still a small event.
 */
export const PG_SNAPSHOT_TEXT_MAX_LENGTH = 2 * 21 + 4_096 * 21;

/**
 * A password reset request as the web app recorded it, before any account was looked up: the
 * Identity service's own background step (the worker's `identity-password-reset-request` consumer)
 * issues the link when the address had an account when the request was recorded. `email` is the
 * address as typed, trimmed and lower-cased, and checked for nothing but its length and that the
 * event can be stored: any address of 1 to 254 characters as typed that is still at most 254 after
 * normalizing is recorded, whether or not it is a valid address, and a malformed one simply matches
 * no account, so the request's answer tells nothing. An address only of whitespace, and one holding
 * what Postgres `jsonb` cannot store (a NUL character or a lone UTF-16 surrogate), is recorded empty:
 * the one address no account has. A longer one is refused before anything is recorded; the producer
 * checks this schema before writing, so no recorded request fails it. `locale` is the reset page's
 * language. `snapshot` is the request snapshot, Postgres's `pg_current_snapshot()` at intake: the
 * consumer issues a link only for an account whose registration and last password write
 * (`users.createdXid`, `users.passwordChangedXid`) are visible in it, that is had committed when the
 * request was recorded (ADR 0033).
 */
export const userPasswordResetRequestReceivedPayloadSchema = z.object({
  email: z.string().max(254).refine(isJsonbStorableText, {
    message: "email must hold no NUL character and no lone UTF-16 surrogate",
  }),
  locale: z.string().regex(/^[a-z]{2}$/),
  // Only a shape and size check, to keep an unbounded string out of the regex and the event:
  // Postgres's `::pg_snapshot` cast in the consumer is the authoritative check, and a snapshot it
  // rejects fails every retry and ends in the DLQ.
  snapshot: z.string().max(PG_SNAPSHOT_TEXT_MAX_LENGTH).regex(PG_SNAPSHOT_TEXT, {
    message: "snapshot must be a pg_snapshot text (xmin:xmax:xip,...)",
  }),
});

export type UserPasswordResetRequestReceivedPayload = z.infer<
  typeof userPasswordResetRequestReceivedPayloadSchema
>;

/**
 * The same `version: 1` payload as its consumer reads it: `snapshot` may be missing, because a
 * request recorded before the deploy that added it has none (an earlier version recorded a
 * `requestSeq` instead, which is ignored), and dead-lettering it as `schema_invalid` would leave it
 * undecided. Its consumer decides such a request `expired`, without a link (ADR 0033). Only the
 * consumer uses this schema; the producer checks the strict one above, so every request recorded
 * since carries a snapshot. A snapshot that is present is checked as strictly.
 */
export const receivedPasswordResetRequestPayloadSchema =
  userPasswordResetRequestReceivedPayloadSchema.extend({
    snapshot: userPasswordResetRequestReceivedPayloadSchema.shape.snapshot.optional(),
  });

export type ReceivedPasswordResetRequestPayload = z.infer<
  typeof receivedPasswordResetRequestPayloadSchema
>;
