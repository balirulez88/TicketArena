import { type QueryClient, useQueryClient } from "@tanstack/react-query";

/**
 * After a sign-in, a sign-up or a sign-out: every cached answer was read as the previous principal
 * (an order, its contact email, a hold). Invalidating alone would keep that data on screen until a
 * refetch succeeds, and a refetch the new principal is refused (NOT_FOUND) never replaces it. So the
 * requests still in flight are cancelled and every query is reset to no data before it reloads.
 */
export async function forgetPreviousPrincipal(queryClient: QueryClient): Promise<void> {
  await queryClient.cancelQueries();
  await queryClient.resetQueries();
}

/** `forgetPreviousPrincipal` over the provider's query client. */
export function useForgetPreviousPrincipal(): () => Promise<void> {
  const queryClient = useQueryClient();
  return () => forgetPreviousPrincipal(queryClient);
}
