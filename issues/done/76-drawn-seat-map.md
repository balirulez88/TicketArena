# 76: Drawn seat map with transitions between taken and free seats

**What to build:** on the event page the seat map is drawn as the venue: each section is a drawn
block with its name and its seats drawn in rows inside it, in the new look's light and dark tokens.
A seat that becomes held, in checkout or sold, or becomes free again, changes with a short CSS
transition (off under `prefers-reduced-motion`). The seat map stream, its polling fallback and the
`queue.status` heartbeat work exactly as today, and the selection rules are unchanged (at most 6
seats; a seat that is not available cannot be selected). Seats stay keyboard operable and keep
their accessible names. No existing test is deleted. The E2E suite captures the drawn seat map in
light and in dark mode. The architecture docs' Web UI section describes the drawing.
Spec: docs/specs/new-look-and-local-stack.md

**Blocked by:** 75

**Owns:** apps/web/src/components/seat-map, apps/web/src/components/events/event-page.tsx, apps/web/src/components/events/seat-map-live.test.tsx, apps/web/src/app/globals.css, apps/e2e/tests/seat-map-stream.spec.ts, docs/architecture/index.md

**Shared:** docs/index.md

**Status:** done

**Completed:** 2026-12-05 on devflow/run-202612051232 (run 202612051232)

- [ ] Each section is drawn as a labelled group containing its rows of seats, and each seat shows its status visually and through a status attribute the transition styles key on
- [ ] A hold and a release that arrive over the seat map stream change the affected seat on the drawn map (accessible name and status) without a reload, while the stream and polling behaviour stays as before
- [ ] The map is keyboard operable: Tab reaches the seats, arrow keys move between neighbouring seats within a section, Enter and Space select and deselect, and every seat has an accessible name with section, row, number, price and status
- [ ] Selection rules hold on the drawn map: a held, in-checkout or sold seat cannot be selected, at most 6 seats can be selected and a further attempt says so, and a selected seat that becomes taken can still be deselected
- [ ] The E2E suite captures the drawn seat map in light and in dark mode, after a seat changed over the live stream
