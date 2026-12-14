import { z } from "zod";

/**
 * Asks the Notification service to email a user their confirmation link. It carries the address
 * because Notification may not read identity's tables (ADR 0009). `link` is site-relative
 * (`/<locale>/confirm-email?token=...`): the web app has no configured public origin, and one taken
 * from a request's Host header could be forged into the mail. The token in it is useless once it
 * expires, is used, or a later resend replaced it.
 */
export const userVerificationRequestedPayloadSchema = z.object({
  userId: z.uuid(),
  email: z.email(),
  link: z.string().regex(/^\/[a-z]{2}\/confirm-email\?token=[A-Za-z0-9_-]+$/),
});

export type UserVerificationRequestedPayload = z.infer<
  typeof userVerificationRequestedPayloadSchema
>;
