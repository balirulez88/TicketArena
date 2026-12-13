import type { AuthCookie } from "../identity/user-sessions";

/**
 * Test-only: the `ta_auth` seam of a request that presents no auth cookie, for contexts built by
 * hand. Issuing or clearing throws, so a test that signs in must use the real context instead.
 */
export const noAuthCookie: AuthCookie = {
  presented: undefined,
  issue: () => {
    throw new Error("no auth cookie is issued here");
  },
  clear: () => {
    throw new Error("no auth cookie is cleared here");
  },
};
