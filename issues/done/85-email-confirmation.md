# 85: Email confirmation

**What to build:** A registered user confirms their email through a link. Registration issues a
confirmation token (random, only its hash stored, single-use, valid 24 hours) and writes
`user.verification_requested` (address and link) to the identity outbox in the same transaction.
The relay publishes the identity outbox, the admin live feed includes it, and the mock
Notification service records exactly one email per message, duplicate delivery included. The
confirmation page redeems the token with one conditional update in the same transaction as
setting `emailVerifiedAt`. A signed-in, unconfirmed user can request a new link: at most 1 per
60 seconds and 5 per 24 hours per user; each resend invalidates the earlier tokens; a resend for a
confirmed user is a successful no-op. Invalid, expired or used tokens answer `TOKEN_INVALID`. Pages
and texts in both languages. Add the new envelope schema and update the messaging, identity and
notification docs and the glossary.
Spec: docs/specs/accounts-orders-and-event-search.md

**Blocked by:** 83

**Status:** done

**Completed:** 2026-12-14 on devflow/run-202612132034-g85 (run 202612132034)

- [ ] A registration yields exactly one `user.verification_requested` outbox row and, through the Notification consumer, exactly one mock email record for that address, also when the message is delivered twice
- [ ] Redeeming a valid token confirms the email (`session.whoami` reports it confirmed)
- [ ] Two concurrent redemptions of a valid, unused token: exactly one succeeds, the other is `TOKEN_INVALID`; for an expired or already used token both are `TOKEN_INVALID`
- [ ] A resend invalidates every earlier token of the user; a second resend within 60 seconds and a sixth within 24 hours are `RATE_LIMITED`; a resend for a confirmed user succeeds and sends nothing
- [ ] The identity outbox rows appear in `admin.feed`
