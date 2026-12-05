# New look, drawn seat map and a one-command local stack

**Status:** ready-for-agent

[← Specs](index.md)

## Problem

The web app looks like a scaffold: the home page is a title and a link, every page draws its own
header, there is no footer and no dark mode, and the seat map is a grid of plain square buttons
that does not look like a venue. A seat taken by someone else simply changes colour, which is easy
to miss. Running the whole system locally takes several commands (infrastructure, migrations,
seed, worker, web), and the only container setup that builds the apps is the load-test stack.

## Solution

- A new look on the existing shadcn/ui and Tailwind tokens: a home page with featured events, event
  cards in the events list, one shared header and footer on every page, and a light/dark theme
  switch (`next-themes`) that follows the system setting until the visitor picks one.
- On the event page, a drawn seat map: each section is drawn as a block of a venue, its seats as
  seats inside it, and a seat that becomes held or free changes with a short transition. Its live
  updates (the seat map stream, with polling as the fallback) work exactly as today.
- `docker compose -f infra/local/compose.yaml up --build` starts the whole application locally:
  Postgres, Redis and NATS, the migrations, the seed, the worker and the web app.

## User stories

1. As a visitor, I want a home page that shows featured events, so that I can go straight to a
   sale.
2. As a visitor, I want every event shown as a card with its venue, date and on-sale status, so
   that I can compare them at a glance.
3. As a visitor, I want the same header and footer on every page, so that I can always get back to
   the events.
4. As a visitor, I want a dark mode that follows my system and that I can switch, so that the site
   is comfortable at night.
5. As an admitted buyer, I want the seat map to look like the venue's sections, so that I know
   where I would sit.
6. As an admitted buyer, I want a seat that someone else takes or frees to change visibly, so that
   I notice it.
7. As a keyboard or screen-reader user, I want to move between seats, select them and hear what
   each seat is, as today.
8. As a developer, I want one command that starts the whole app in containers, so that I can try it
   without installing anything but Docker.

## Implementation decisions

- **Theme:** `next-themes` with the `class` strategy, so the existing `.dark` token block and the
  `dark` custom variant apply unchanged; the default is the system preference and a choice is
  remembered by the browser. The root layout renders the theme provider, header and footer once.
- **Featured events:** chosen on the client from the existing `events.list` answer (no schema or
  API change): the events on sale now first, then the next ones to go on sale, at most three.
- **Event card:** one component used by the home page and the events list.
- **Seat map drawing:** the seat map stays one component that receives the seats and owns no data
  fetching; the event page and its stream/polling hook are not changed in behaviour. Each section is
  a drawn block with its name; seats are drawn in rows inside it. Seats remain native buttons (or
  elements with the same roles, names, `aria-pressed` and `aria-disabled`), so the existing seat map
  tests keep their meaning. Transitions are CSS only and are turned off under
  `prefers-reduced-motion`.
- **Selection rules unchanged:** the selection store (at most 6 seats; a seat not available cannot
  be selected; a selected seat that becomes taken can still be deselected) is not changed.
- **Local stack:** a separate Compose project under `infra/local/`, built from the existing images
  (`infra/load/web.Dockerfile`, `infra/fly/worker/Dockerfile`) and laid out like
  `infra/load/compose.yaml` (migrate, worker, web), with Postgres, Redis and NATS extended from the
  root `docker-compose.yml`. Its own project name and volumes, and no host port other than the web
  app's, so it never clashes with `pnpm infra:up`. Secrets are throwaway values for a disposable
  local stack. The root `Dockerfile` (Ralph sandbox) and root `docker-compose.yml` do not change.
- **Dependencies:** only the new-look ticket changes dependencies (`apps/web/package.json`
  dependencies and `pnpm-lock.yaml`).

## Testing decisions

- Component tests (Vitest, jsdom, Testing Library) through rendered output and roles, as in
  `components/events/events.test.tsx` and `components/seat-map/seat-map.test.tsx`. Only system
  boundaries are faked: tRPC over a fake fetch, `EventSource`, time, `matchMedia`.
- The seat map's live behaviour is tested through the event page with a fake `EventSource`, as the
  existing stream tests in `components/events/queue-and-hold.test.tsx` do.
- The local stack's Compose file is pinned by a Vitest test that reads it, as
  `apps/worker/src/deploy-config.test.ts` pins the Fly.io files; starting it is checked once by
  hand after integration and recorded in the run's log.
- E2E (Playwright) captures the new home page and the drawn seat map in light and dark mode.
- No existing test is deleted.

## Assumptions

- Featured events are derived from `events.list` (on sale first, then upcoming, at most three); no
  new "featured" field in the catalog.
- The theme switch offers light, dark and system; the default is system.
- The local stack publishes only the web app, on `127.0.0.1:${WEB_PORT:-3000}`; it seeds the
  catalog on every start (the seeder is idempotent).
- Booking counters in the local stack reach Redis through an Upstash-compatible REST endpoint as in
  the load-test stack; if that is not wired, they fail best-effort and never fail a booking.

## Out of scope

- New pages, authentication, images for events, internationalisation.
- Any change to the seat map stream, its fallback polling, the selection limit or the server.
- Production deployment changes (Vercel, Fly.io).

## Later

- Event images and a richer venue drawing from real venue geometry.
