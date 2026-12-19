import type { AccountLimits } from "../identity/account-limits";

/**
 * Test-only: the account limits of a context built by hand, for procedures that never sign in,
 * register, request or redeem a password reset, or change a password. Every step throws, so a
 * test that does must use the real context instead.
 */
export const noAccountLimits: AccountLimits = {
  beforeSignIn: () => Promise.reject(new Error("no sign-in is limited here")),
  beforeRegistration: () => Promise.reject(new Error("no registration is limited here")),
  beforeResetRequest: () => Promise.reject(new Error("no reset request is limited here")),
  beforePasswordReset: () => Promise.reject(new Error("no password reset is limited here")),
};
