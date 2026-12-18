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
 * issues the link when the address had an account at the request's `occurredAt`. `email` is the
 * address as typed, trimmed and lower-cased, and checked for nothing but its length and that the
 * event can be stored: any address of 1 to 254 characters as typed that is still at most 254 after
 * normalizing is recorded, whether or not it is a valid address, and a malformed one simply matches
 * no account, so the request's answer tells nothing. An address only of whitespace, and one holding
 * what Postgres `jsonb` cannot store (a NUL character or a lone UTF-16 surrogate), is recorded empty:
 * the one address no account has. A longer one is refused before anything is recorded; the producer
 * checks this schema before writing, so no recorded request fails it. `locale` is the reset page's
 * language.
 */
export const userPasswordResetRequestReceivedPayloadSchema = z.object({
  email: z.string().max(254).refine(isJsonbStorableText, {
    message: "email must hold no NUL character and no lone UTF-16 surrogate",
  }),
  locale: z.string().regex(/^[a-z]{2}$/),
});

export type UserPasswordResetRequestReceivedPayload = z.infer<
  typeof userPasswordResetRequestReceivedPayloadSchema
>;
