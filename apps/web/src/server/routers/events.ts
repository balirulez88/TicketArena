import type { CatalogCache } from "../catalog-cache";
import { catalogProcedure, createTRPCRouter } from "../trpc";
import { eventDetailOutput, eventInput, eventListOutput } from "./catalog-schemas";
import { eventNotFound } from "./event-not-found";

// A context without a cache (built by hand in tests) reads Postgres on every call.
const uncached: CatalogCache = {
  eventList: (load) => load(),
  eventDetail: (_eventId, load) => load(),
};

/** What an event answer carries of its venue: the city and zone its start is shown in. */
function venueFields(venue: { name: string; city: string; timeZone: string }) {
  return { venueName: venue.name, city: venue.city, timeZone: venue.timeZone };
}

export const eventsRouter = createTRPCRouter({
  list: catalogProcedure.output(eventListOutput).query(({ ctx }) =>
    (ctx.catalogCache ?? uncached).eventList(async () => {
      const events = await ctx.db().event.findMany({
        include: { venue: true },
        orderBy: [{ onSaleAt: "asc" }, { name: "asc" }],
      });
      return events.map(({ venue, ...event }) => ({ ...event, ...venueFields(venue) }));
    }),
  ),

  get: catalogProcedure
    .input(eventInput)
    .output(eventDetailOutput)
    .query(({ ctx, input }) =>
      // An unknown event throws inside `load`, so the cache stores nothing for it.
      (ctx.catalogCache ?? uncached).eventDetail(input.eventId, async () => {
        const event = await ctx.db().event.findUnique({
          where: { id: input.eventId },
          include: { venue: { include: { sections: { orderBy: { priceMinor: "desc" } } } } },
        });
        if (event === null) {
          throw eventNotFound(input.eventId);
        }
        const { venue, ...fields } = event;
        return { ...fields, ...venueFields(venue), sections: venue.sections };
      }),
    ),
});
