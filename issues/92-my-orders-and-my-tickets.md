# 92: My orders and my tickets

**What to build:** A signed-in user sees My orders (status, event name, total and currency, placed
at) and My tickets (one ticket per seat of each `CONFIRMED` order: event, start time in the venue's
time zone, section, row, seat and ticket code) on account pages in both languages, linked from the
header. Each order line gets a random, unguessable, unique ticket code at placement, shown only
once its order is confirmed. Only the signed-in user's own orders are listed; a guest is sent to
sign in. Update the booking docs and the glossary (Ticket, Ticket code).
Spec: docs/specs/accounts-orders-and-event-search.md

**Blocked by:** 81, 89

**Status:** ready-for-agent

- [ ] My orders lists exactly the signed-in user's orders with their status, event, total and placement time, newest first; another user's and guest orders never appear
- [ ] My tickets lists one ticket per seat of the user's confirmed orders only, with event, time, section, row and seat
- [ ] Ticket codes are unique across all order lines and absent for orders that are not confirmed
- [ ] A guest calling either procedure gets `AUTH_REQUIRED`
