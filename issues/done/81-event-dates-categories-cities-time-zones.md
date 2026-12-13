# 81: Event dates, categories, cities and time zones

**What to build:** An event gets a start time (`startsAt`, stored in UTC) and a category (`CONCERT`,
`THEATRE`, `SPORT`, `OTHER`); a venue gets a city and an IANA time zone. The seed and the load-test
fixture fill them: the seed adds enough events over several categories, cities and dates for later
filtering to matter, and gives **every** seeded event (the demo event included) a future
`startsAt`, so the existing purchase and seat map E2E stay green once holds stop at the start
(ticket 90). `events.list` and `events.get` return the new fields (the list keeps its current
shape here; ticket 82 changes it), and the event card and event page show the start time in the
venue's local time with the zone's abbreviation, formatted for the page's locale. The catalog
cache keys change so no answer of the old shape is served. Record the time-zone decision (UTC
storage, venue-local display and calendar dates) in a new ADR, and update the glossary, the
database and catalog docs and both message files.
Spec: docs/specs/accounts-orders-and-event-search.md

**Blocked by:** None (can start immediately)

**Status:** done

**Completed:** 2026-12-13 on devflow/run-202612131218-g81 (run 202612131218)

- [ ] After a migration and seed, every event has a `startsAt` in the future, a category, and a venue with a city and a valid IANA time zone; the seed spans at least two categories, two cities and two time zones
- [ ] `events.list` and `events.get` return `startsAt`, `category`, `city` and `timeZone` for every event
- [ ] The start time is formatted in the venue's time zone, not the server's or browser's: the same instant shows different local times for venues in different zones, in both `en` and `hu`
- [ ] The event card and the event page show the formatted start time
- [ ] A catalog answer cached before this change is never served after it (the cache key differs)
