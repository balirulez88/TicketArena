# 82: Event search and filters

**What to build:** A visitor searches and filters the event list. `events.list` takes optional
`q` (event or venue name, case- and accent-insensitive through Postgres `unaccent`), `category`,
`city`, `from` / `to` (local calendar dates, inclusive, compared with the event's date in its
venue's time zone), `availableOnly` and `cursor`, and answers `{ items, nextCursor }`: 20 per page,
ordered by `(startsAt, id)`, only events with `startsAt` in the future. The cursor is opaque and
encodes both values; an invalid cursor or filter is a `BAD_REQUEST` naming the field. "Available"
means a seat that is `AVAILABLE`, or `HELD` with its hold expired; `IN_CHECKOUT` and sold seats are
not available. Only the unfiltered first page is served through the catalog cache; filtered
queries read Postgres. The events page offers the search and filters, keeps them in the URL query
string (a shared URL shows the same results) and loads further pages; the home page's featured
events use the new shape. A past event's page stays reachable by its link. Update the catalog and
catalog cache docs, the glossary and both message files.
Spec: docs/specs/accounts-orders-and-event-search.md

**Blocked by:** 81

**Status:** done

**Completed:** 2026-12-13 on devflow/run-202612131218-g81 (run 202612131218)

- [ ] `q` matches event and venue names regardless of case and accents (e.g. `jazz` finds "Riverside Jazz Night", `szinhaz` finds "Színház"), and each of `category`, `city`, `from`/`to` and their combination filters correctly; past events are never listed
- [ ] The date range uses the venue's local date: an event just after local midnight is in that day's range even though its UTC date is the day before
- [ ] `availableOnly` keeps an event whose only free seat is held by an expired hold, and drops sold-out events and events whose remaining seats are all `IN_CHECKOUT`
- [ ] Paging with the cursor over more than 20 events, several with an identical `startsAt`, returns every event exactly once in `(startsAt, id)` order; an invalid cursor is a `BAD_REQUEST` naming `cursor`
- [ ] The unfiltered first page is served from the catalog cache, a filtered query is not; the events page restores its filters from the URL query string
