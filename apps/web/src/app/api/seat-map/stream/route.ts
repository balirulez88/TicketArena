import { createSeatMapStream } from "@/server/seat-map-stream";
import { sharedBooking, sharedServices } from "@/server/trpc";

export const dynamic = "force-dynamic";

/** Seconds; the server closes every connection before this (`lifetimeMs`). */
export const maxDuration = 300;

// The event id is in the query, not the path: `vercel.json` names this file in a glob, where the
// brackets of a dynamic segment would be a character class.
export const GET = createSeatMapStream({
  db: sharedBooking.db,
  catalogLimit: sharedServices.catalogLimit,
  logger: sharedServices.logger,
});
