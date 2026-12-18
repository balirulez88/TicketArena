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
 * A password reset request as the web app recorded it, before any account was looked up: the
 * Identity service's own background step (the worker's `identity-password-reset-request` consumer)
 * issues the link when the address had an account before the request (`requestSeq`). `email` is the
 * address as typed, trimmed and lower-cased, and checked for nothing but its length and that the
 * event can be stored: any address of 1 to 254 characters as typed that is still at most 254 after
 * normalizing is recorded, whether or not it is a valid address, and a malformed one simply matches
 * no account, so the request's answer tells nothing. An address only of whitespace, and one holding
 * what Postgres `jsonb` cannot store (a NUL character or a lone UTF-16 surrogate), is recorded empty:
 * the one address no account has. A longer one is refused before anything is recorded; the producer
 * checks this schema before writing, so no recorded request fails it. `locale` is the reset page's
 * language. `requestSeq` is the request's place in `identity.account_event_seq`, the one sequence
 * that also stamps a registration (`users.createdSeq`) and every password write
 * (`users.passwordChangedSeq`): the consumer issues a link only for an account created, and last
 * given a password, before it. A positive integer within JSON's safe integers.
 */
export const userPasswordResetRequestReceivedPayloadSchema = z.object({
  email: z.string().max(254).refine(isJsonbStorableText, {
    message: "email must hold no NUL character and no lone UTF-16 surrogate",
  }),
  locale: z.string().regex(/^[a-z]{2}$/),
  requestSeq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

export type UserPasswordResetRequestReceivedPayload = z.infer<
  typeof userPasswordResetRequestReceivedPayloadSchema
>;

/**
 * The same `version: 1` payload as its consumer reads it: `requestSeq` may be missing, because a
 * request recorded before the deploy that added it has none, and dead-lettering it as
 * `schema_invalid` would leave it undecided. Its consumer decides such a request without a link
 * (ADR 0033). Only the consumer uses this schema; the producer checks the strict one above, so every
 * request recorded since carries `requestSeq`. A `requestSeq` that is present is checked as strictly.
 */
export const receivedPasswordResetRequestPayloadSchema =
  userPasswordResetRequestReceivedPayloadSchema.extend({
    requestSeq: userPasswordResetRequestReceivedPayloadSchema.shape.requestSeq.optional(),
  });

export type ReceivedPasswordResetRequestPayload = z.infer<
  typeof receivedPasswordResetRequestPayloadSchema
>;
