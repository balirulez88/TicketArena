# 91: Sign in from the waiting room

**What to build:** An admitted guest who presses hold is sent to sign in or register with a return
URL to the event; the seat selection is kept in the browser, and it is not a hold. Throughout the
event-linked sign-in, registration and confirmation pages (the "confirmation needed" view
included), the normal waiting-room polling of `queue.status` every 3 seconds continues for that
event, which keeps the device's existing active slot from being reaped; it never resets or extends
the admission's 30-minute expiry, never re-admits, and never revives an expired or revoked
admission or a reaped slot. Signing in neither clears nor extends the queue position or admission.
Back on the event page the admission and the selected seats are checked again: an expired
admission or reaped slot leads back to the queue room with a clear message, and seats taken
meanwhile leave the selection with a message. Texts in both languages; update the waiting room
docs.
Spec: docs/specs/accounts-orders-and-event-search.md

**Blocked by:** 85, 89

**Status:** ready-for-agent

- [ ] Signing in keeps the device's queue position and admission, and leaves the admission's expiry unchanged
- [ ] With the clock controlled, a session that keeps polling `queue.status` past 90 seconds while signing in keeps its active slot, and its admission expiry is unchanged by the polling
- [ ] Once the admission has expired, been revoked or its slot reaped, polling never reports `ADMITTED` again and issues no new admission token
- [ ] An admission that expires during sign-in: afterwards `queue.status` no longer reports `ADMITTED` and `holdSeats` is refused with no hold created
- [ ] Back on the event page, an expired admission shows the queue room with its message, and a selected seat taken meanwhile is removed from the selection with a message
