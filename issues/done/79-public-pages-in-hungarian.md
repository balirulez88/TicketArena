# 79: The public pages in Hungarian

**What to build:** every public page reads in Hungarian under `/hu/...`: the home page, the events
list, the event page with its seat map, hold, checkout and waiting-room states, the order page, and
the shared header and footer, including the empty, loading and error states they show. Dates,
times and prices are formatted for the page's locale with `next-intl`'s formatters (Hungarian date
order and `Ft`, English as today). Under `/en/...` nothing visible changes.
Spec: docs/specs/languages-and-catalog-cache.md

**Blocked by:** 78

**Owns:** apps/web/messages, apps/web/src/app/[locale], apps/web/src/components/home, apps/web/src/components/events, apps/web/src/components/seat-map, apps/web/src/components/hold, apps/web/src/components/checkout, apps/web/src/components/queue, apps/web/src/components/site, apps/web/src/components/theme, apps/web/src/lib/format.ts, apps/web/src/lib/format.test.ts, apps/e2e/tests/home.spec.ts, docs/architecture/languages.md

**Shared:** docs/index.md, docs/architecture/index.md, docs/glossary.md

**PR:** languages

**Status:** done

**Completed:** 2026-12-07 on devflow/run-202612072009-languages (run 202612072009)

- [ ] The `hu` message file has every key the `en` file has, and a test fails when a key is missing from either
- [ ] The home, events, event and order pages under `/hu` show no English user-facing text, including the seat map's legend, the hold timer, the checkout and the waiting-room states and their error messages
- [ ] Dates, times and prices on the public pages are formatted with the page's locale; a test pins one Hungarian and one English example of each
- [ ] Under `/en` the pages' texts and formats are unchanged
- [ ] An E2E spec opens the home page and an event page under `/hu` and finds Hungarian text on both

**Documentation deliverable (reviewed, not test-verified):** the languages docs page describes how
to add a text and how to add a language.
