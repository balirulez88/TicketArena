import { parseCatalogCacheExpiryEnv } from "./server/env";

/**
 * Runs once when a Next.js server starts, before it serves a request. Settings checked here have a
 * default and need no secret, so a build or a test without them still starts; a value that is set
 * but invalid stops the server with a message naming the variable (ticket 80).
 */
export function register(): void {
  parseCatalogCacheExpiryEnv(process.env);
}
