import { z } from "zod";

/**
 * Asks the Notification service to email a user their password reset link. It carries the address
 * because Notification may not read identity's tables (ADR 0009). `link` is site-relative
 * (`/<locale>/reset-password?token=...`) for the same reason as the confirmation link: one built
 * from a request's Host header could be forged into the mail. The token in it is useless once it
 * expires (30 minutes), is used, or another reset or a password change invalidated it.
 */
export const userPasswordResetRequestedPayloadSchema = z.object({
  userId: z.uuid(),
  email: z.email(),
  link: z.string().regex(/^\/[a-z]{2}\/reset-password\?token=[A-Za-z0-9_-]+$/),
});

export type UserPasswordResetRequestedPayload = z.infer<
  typeof userPasswordResetRequestedPayloadSchema
>;
