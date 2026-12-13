# 90: No new holds after the event starts

**What to build:** Once an event's `startsAt` has passed, a new hold is refused with
`EVENT_STARTED`, and the event page says so in both languages. The start shortens nothing already
under way: a hold made before the start may still be ordered while it is valid, and a placed order
may still be paid until its existing payment deadline. Update the booking docs and the glossary.
Spec: docs/specs/accounts-orders-and-event-search.md

**Blocked by:** 81, 89

**Status:** ready-for-agent

- [ ] With the clock after `startsAt`, `holdSeats` is `EVENT_STARTED` and creates no hold
- [ ] A hold made before `startsAt` and still valid after it can be ordered
- [ ] An order placed before `startsAt` whose payment is captured after it but before its payment deadline is confirmed
- [ ] The event page shows the `EVENT_STARTED` message for a started event
