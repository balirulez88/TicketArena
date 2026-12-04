import { readSeatMap } from "../seat-map";
import { catalogProcedure, createTRPCRouter } from "../trpc";
import { seatMapInput, seatMapOutput } from "./catalog-schemas";
import { eventNotFound } from "./event-not-found";

export const seatsRouter = createTRPCRouter({
  map: catalogProcedure
    .input(seatMapInput)
    .output(seatMapOutput)
    .query(async ({ ctx, input }) => {
      const map = await readSeatMap(ctx.db(), input.eventId);
      if (map === undefined) {
        throw eventNotFound(input.eventId);
      }
      return map;
    }),
});
