import type { z } from "zod";
import { eventCategory, eventListFilters } from "@/server/routers/catalog-schemas";

export type EventCategory = z.output<typeof eventCategory>;

export const EVENT_CATEGORIES: readonly EventCategory[] = eventCategory.options;

/** The filters of the events page, as `events.list` takes them; an absent one does not filter. */
export interface EventFilters {
  readonly q?: string;
  readonly category?: EventCategory;
  readonly city?: string;
  readonly from?: string;
  readonly to?: string;
  readonly availableOnly?: boolean;
}

/**
 * The filters a URL query string carries. A URL is anyone's input (an old link, a typo), so a value
 * `events.list` would refuse is dropped rather than failing the page; empty text means no filter.
 */
export function filtersFromQuery(params: URLSearchParams): EventFilters {
  const text = (schema: z.ZodType<string>, name: string) => {
    const parsed = schema.safeParse(params.get(name) ?? "");
    return parsed.success && parsed.data !== "" ? parsed.data : undefined;
  };
  const parsedCategory = eventListFilters.category.safeParse(params.get("category"));
  const q = text(eventListFilters.q, "q");
  const category = parsedCategory.success ? parsedCategory.data : undefined;
  const city = text(eventListFilters.city, "city");
  const from = text(eventListFilters.from, "from");
  const to = text(eventListFilters.to, "to");
  return {
    ...(q === undefined ? {} : { q }),
    ...(category === undefined ? {} : { category }),
    ...(city === undefined ? {} : { city }),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(params.get("availableOnly") === "true" ? { availableOnly: true } : {}),
  };
}

/** The query string that `filtersFromQuery` reads back as `filters`; empty for no filter. */
export function filtersToQuery(filters: EventFilters): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(filters)) {
    if (value !== undefined) {
      params.set(name, String(value));
    }
  }
  return params.toString();
}
