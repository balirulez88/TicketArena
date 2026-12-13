import type { CatalogCache } from "../catalog-cache";
import { catalogProcedure, createTRPCRouter } from "../trpc";
import { eventDetailOutput, eventInput, eventListInput, eventListOutput } from "./catalog-schemas";
import { eventNotFound } from "./event-not-found";
import { isFiltered, searchEvents } from "./event-search";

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
  list: catalogProcedure
    .input(eventListInput)
    .output(eventListOutput)
    .query(({ ctx, input = {} }) => {
      const now = ctx.now();
      const load = () => searchEvents(ctx.db(), now, input);
      // Only the unfiltered first page is cached (ADR 0030): it is what most visitors and the home
      // page ask for, while filtered queries and later pages would each need their own key. A
      // started event is never listed, so a stored page that holds one is reloaded rather than
      // trimmed: trimming would leave a short page with a cursor that skips the next event.
      return isFiltered(input)
        ? load()
        : (ctx.catalogCache ?? uncached).eventList(load, (page) =>
            page.items.every((event) => event.startsAt > now),
          );
    }),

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
