import type { Logger } from "@ticketarena/contracts";
import { createTRPCClient, httpLink } from "@trpc/client";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import superjson from "superjson";
import { issueSessionCookieValue } from "../identity/identity";
import { logProcedureError } from "../logger";
import { type AppRouter, appRouter } from "../routers/_app";
import type { ContextRequest, RequestContext } from "../trpc";
import { WIRE_URL } from "./wire-client";

/**
 * Test-only: a browser over the wire. It holds a signed `ta_session` (the device identity the
 * proxy would issue) and keeps the `ta_auth` cookie each response sets or clears, as a real browser
 * keeps cookies, so a test drives sign-in state only through the procedures. Only the network is
 * left out; the router, context factory and error formatter are the app's own.
 */
export async function newCookieBrowser(options: {
  readonly sessionSecret: string;
  readonly createContext: (request: ContextRequest) => Promise<RequestContext>;
  readonly logger: Logger;
  /** The client address Vercel's proxy would report (`x-vercel-forwarded-for`); none by default. */
  readonly address?: string;
}) {
  const jar = new Map<string, string>([
    ["ta_session", await issueSessionCookieValue(options.sessionSecret)],
  ]);
  const onError = logProcedureError(options.logger);
  const client = createTRPCClient<AppRouter>({
    links: [
      httpLink({
        url: WIRE_URL,
        transformer: superjson,
        fetch: async (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set("cookie", [...jar].map(([name, value]) => `${name}=${value}`).join("; "));
          if (options.address !== undefined) {
            headers.set("x-vercel-forwarded-for", options.address);
          }
          const response = await fetchRequestHandler({
            endpoint: "/api/trpc",
            req: new Request(input, {
              method: init?.method ?? "GET",
              headers,
              ...(init?.body === undefined ? {} : { body: init.body }),
            }),
            router: appRouter,
            createContext: ({ req, resHeaders }) => options.createContext({ req, resHeaders }),
            onError,
          });
          for (const header of response.headers.getSetCookie()) {
            const [pair = ""] = header.split(";");
            const separator = pair.indexOf("=");
            if (pair.slice(0, separator) !== "ta_auth") {
              continue;
            }
            const value = pair.slice(separator + 1);
            if (value === "" || header.includes("Max-Age=0")) {
              jar.delete("ta_auth");
            } else {
              jar.set("ta_auth", value);
            }
          }
          return response;
        },
      }),
    ],
  });
  return { client, jar };
}
