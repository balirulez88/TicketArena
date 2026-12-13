/**
 * Postgres has no year 0 (1 BC is followed by 1 AD), while ISO 8601 and zod accept `0000`: such a
 * date in a filter or a cursor would fail the query as an internal error instead of being refused
 * naming its field.
 */
export function inStorableYears(isoDate: string): boolean {
  return !isoDate.startsWith("0000");
}

export const STORABLE_YEARS = { message: "must be a date from the year 0001 on" };
