# 75: New look: home page with featured events, event cards, shared header and footer, dark mode

**What to build:** the web app gets a new look on the existing shadcn/ui and Tailwind tokens. The
home page shows up to three featured events (on sale now first, then the next to go on sale, from
`events.list`) as event cards with a link to all events; the events list shows the same event cards
(name, venue, date, on-sale status, link to the event page). Every page has one shared header (brand
linking home, a link to the events, the theme switch) and footer, rendered once by the root layout.
Dark mode uses `next-themes` with the `class` strategy, so the existing `.dark` tokens apply; it
follows the system setting until the visitor picks light, dark or system, and the choice is
remembered. This is the only ticket of the change that may change dependencies (`next-themes` in
`apps/web/package.json` dependencies, and `pnpm-lock.yaml`). The E2E suite captures the home page
in light and in dark mode. The architecture docs' Web UI section describes the layout, the theme
and the featured-event rule.
Spec: docs/specs/new-look-and-local-stack.md

**Blocked by:** None (can start immediately)

**Owns:** apps/web/package.json, pnpm-lock.yaml, apps/web/src/app/layout.tsx, apps/web/src/app/page.tsx, apps/web/src/app/globals.css, apps/web/src/app/api-status.tsx, apps/web/src/app/events/page.tsx, apps/web/src/components/site, apps/web/src/components/home, apps/web/src/components/theme, apps/web/src/components/ui, apps/web/src/components/events/event-card.tsx, apps/web/src/components/events/events-list.tsx, apps/web/src/components/events/events.test.tsx, apps/e2e/tests/home.spec.ts, docs/architecture/index.md

**Shared:** docs/index.md

**Status:** done

**Completed:** 2026-12-05 on devflow/run-202612051232 (run 202612051232)

- [ ] The home page shows at most three featured events as event cards, events on sale before upcoming ones, each linking to its event page, plus a link to all events; with no events it says so
- [ ] The events list renders every event as the same event card with name, venue, date and on-sale status
- [ ] Every page (home, events, an event, an order, admin) has the shared header with a home link, an events link and the theme switch, and the shared footer
- [ ] The theme switch sets light, dark or system; dark puts the `dark` class on the document root, the choice survives a reload, and without a choice the system preference applies
- [ ] The E2E suite loads the new home page and captures it in light and in dark mode
