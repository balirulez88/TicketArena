import { z } from "zod";

/**
 * A password reset request as the web app recorded it, before any account was looked up: the
 * Identity service's own background step (the worker's `identity-password-reset-request` consumer)
 * issues the link when the address has an account. `email` is the address as typed, trimmed and
 * lower-cased, and checked for nothing but its length: any address of 1 to 254 characters as typed
 * that is still at most 254 after normalizing is recorded, whether or not it is a valid address
 * (one that is only whitespace is recorded empty), and a malformed one simply matches no account,
 * so the request's answer tells nothing. A longer one is refused before anything is recorded; the
 * producer checks this schema before writing, so no recorded request fails it. `locale` is the
 * reset page's language.
 */
export const userPasswordResetRequestReceivedPayloadSchema = z.object({
  email: z.string().max(254),
  locale: z.string().regex(/^[a-z]{2}$/),
});

export type UserPasswordResetRequestReceivedPayload = z.infer<
  typeof userPasswordResetRequestReceivedPayloadSchema
>;
