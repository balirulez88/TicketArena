# 88: Password reset, password change, sign out everywhere

**What to build:** A user who forgot their password requests a reset link (token random, only its
hash stored, single-use, valid 30 minutes, sent as `user.password_reset_requested` through the
identity outbox to the mock Notification service). The request answers the same whether or not
the email exists, and is limited to 3 per email and 10 per IP per hour (fail closed). Redeeming
the token sets the new password and revokes all of the user's sessions in one transaction, with
the same conditional single-use update as confirmation; that transaction also invalidates every
other unused reset token of the user, serialized per user (a user-level row lock), so an earlier
or leaked link can never set the password again. A signed-in user changes their password with the
current one, which revokes their other sessions and invalidates every unused reset token, and can sign out everywhere, which
revokes all of them. Pages and texts in both languages; update the identity docs and the
glossary.
Spec: docs/specs/accounts-orders-and-event-search.md

**Blocked by:** 84, 85

**Status:** done

**Completed:** 2026-12-17 on devflow/run-202612171327-g88 (run 202612171327)

- [ ] A reset request answers identically for a known and an unknown email, and only a known email yields exactly one mock email record (duplicate delivery included); the 4th request per email and the 11th per IP within an hour are `RATE_LIMITED`
- [ ] Redeeming a valid reset token sets the new password and every earlier `ta_auth` of the user is never accepted again
- [ ] Two concurrent redemptions of a valid, unused reset token: exactly one succeeds, the other is `TOKEN_INVALID`; for an expired or already used token both are `TOKEN_INVALID`
- [ ] Two reset tokens A and B of one user: after a reset with B, A is `TOKEN_INVALID` and the password stays B's; after a password change both are `TOKEN_INVALID`; concurrent redemptions of A and B: exactly one succeeds, the other is `TOKEN_INVALID`
- [ ] A password change with the wrong current password is refused; with the right one the current session keeps working and every other session of the user is never accepted again
- [ ] Sign out everywhere: no `ta_auth` of the user is accepted afterwards
