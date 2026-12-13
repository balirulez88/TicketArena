# 0031: Event times stored in UTC, shown and dated in the venue's time zone

- **Status:** Accepted
- **Date:** 2026-12-13
- **Spec:** [Accounts, own orders and tickets, event search](../specs/accounts-orders-and-event-search.md)

## Context

Events get a start time (`startsAt`), and the event list is about to be filtered by date range
(ticket 82) and holds refused once an event has started (ticket 90). Venues are in different cities
and time zones (Budapest, Vienna, London in the seed). The page is rendered on a server whose zone
is not the venue's and read in a browser whose zone may be neither. A visitor wants the time the
doors open, and a date filter "from 2027-03-15" means that calendar day where the event happens.
Until now the pages showed dates in the browser's zone, which was fine for an on-sale moment but is
wrong for when a show starts.

## Decision

An instant is stored in UTC; the venue says where it is shown.

- **Storage:** `events.startsAt` is `timestamptz` (an instant, like `onSaleAt`). `venues.timeZone`
  is an IANA zone name (`Europe/Budapest`), `venues.city` the city's name. Comparisons with "now"
  (the past-event cut-off of ticket 82, `EVENT_STARTED` of ticket 90) use the instant and the server's clock, never a zone.
- **Display:** an event's start is formatted in its venue's zone with the zone's abbreviation, in
  the page's locale (`formatEventStart(startsAt, locale, timeZone)` in `apps/web/src/lib/format.ts`,
  `Intl.DateTimeFormat` with `timeZone` and `timeZoneName: "short"`): `Mar 15, 2027, 8:00 PM GMT+1`
  and `2027. márc. 15. 20:00 CET` for Budapest, `7:00 PM GMT` / `19:00 GMT` for London, the same
  instant. The server render and the browser therefore show the same text. The abbreviation is
  whatever the locale's CLDR data has (`CET`/`CEST` in Hungarian, `GMT+1` in English).
- **Calendar dates:** a date filter (`from`/`to`, `YYYY-MM-DD`, ticket 82) is compared with the event's date
  in its venue's zone (Postgres `startsAt AT TIME ZONE venues."timeZone"`), not with a UTC date.
- **The API carries the zone:** `events.list` and `events.get` return `startsAt`, `category`,
  `city` and `timeZone`, so a client never needs to know where a venue is to format its time.
- Other moments (on-sale, queue opening, payment deadline) keep their current display in the
  visitor's zone: they are deadlines for the visitor, not local times of a place.

## Alternatives considered

- **Local wall-clock time without a zone (`timestamp` plus the zone beside it):** reads naturally
  but makes "has it started?" depend on converting on every comparison, and a daylight-saving gap
  or overlap makes some local times ambiguous.
- **Show in the browser's zone:** no zone per venue needed, but a buyer in London sees a Budapest
  concert an hour early, and the server render (server zone) differs from the hydrated page.
- **A UTC offset per venue instead of an IANA name:** fixed offsets break at every daylight-saving
  change; only the IANA name knows the rules for a given date.
- **next-intl's `useFormatter`:** it formats with one configured time zone for the page, not one per
  event; `Intl.DateTimeFormat` with the locale from `useLocale()` is used instead.

## Consequences

- Each venue must have a valid IANA zone; the API's output schema refuses a zone the runtime cannot
  format in, and the seed and load-test fixture always set one.
- The displayed abbreviation depends on the runtime's ICU data and the locale (some zones read as a
  GMT offset); tests pin the current Node's output.
- A catalog seeded before this change keeps its events: the migration gives them category `OTHER`,
  a start 30 days after the later of the migration time, the on-sale and the queue close, and their
  venues `Budapest` / `Europe/Budapest`. Reset the database to get the seed's own values.
- Cached catalog answers of the old shape are never served: the cache keys carry a version
  (`catalog:v2:...`, [ADR 0030](0030-catalog-read-through-cache.md)).
