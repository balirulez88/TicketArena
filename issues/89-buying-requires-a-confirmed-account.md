# 89: Buying requires a confirmed account

**What to build:** Holding seats requires a signed-in user with a confirmed email, on top of this
device's admission token: a guest gets `AUTH_REQUIRED` (tRPC `UNAUTHORIZED`), an unconfirmed user
`EMAIL_NOT_VERIFIED` (`FORBIDDEN`), and the event page shows each with a sign-in link or the resend
button. The buyer limit of 6 seats per event keys on `userId` across all the user's devices, under
the existing advisory lock. Orders gain a nullable `userId`; the order's contact email is the
account's confirmed email (not editable in checkout), the phone stays optional. A user's holds and
orders (`booking.activeHold`, `getHold`, `releaseHold`, `placeOrder`, `getOrder`) work on any of
their devices; another user's or a guest's hold or order answers exactly as a non-existent id.
Existing guest orders are never attached to an account. The existing purchase and seat map stream
E2E tests switch to a registered buyer confirmed through the mock mailbox and keep every check
they make today. Update the booking and identity docs and the glossary (`BuyerKey`, Buyer limit).
Spec: docs/specs/accounts-orders-and-event-search.md

**Blocked by:** 83, 85, 87

**Status:** ready-for-agent

- [ ] `booking.holdSeats` is `AUTH_REQUIRED` for a guest and `EMAIL_NOT_VERIFIED` for an unconfirmed user, and creates no hold in either case
- [ ] The buyer limit counts per user across two sessions of the same user, also when both hold at the same moment (no more than 6 seats in total)
- [ ] A placed order stores the user's id and the account's confirmed email, whatever contact email the request carries
- [ ] Another user's or a guest's hold or order cannot be read, released or ordered, with the same answer as for a non-existent id; the owner reaches it from a second session
- [ ] The existing purchase and seat map stream E2E tests pass with a confirmed account and keep their original checks
