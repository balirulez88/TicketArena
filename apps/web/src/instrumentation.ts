import { parseCatalogCacheExpiryEnv, parseMockMailboxEnv } from "./server/env";

/**
 * Runs once when a Next.js server starts, before it serves a request. Settings checked here need
 * nothing a build or a test without them lacks, so those still start; a value that is set but
 * invalid stops the server with a message naming the variable (ticket 80). The mock mailbox is
 * checked here so a Vercel deployment with it enabled never serves a request (ticket 87).
 */
export function register(): void {
  parseCatalogCacheExpiryEnv(process.env);
  parseMockMailboxEnv(process.env);
}
