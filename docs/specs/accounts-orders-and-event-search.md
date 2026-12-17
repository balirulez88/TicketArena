# Accounts, own orders and tickets, event search

**Status:** ready-for-agent

[← Specs](index.md)

Phase A of the post-MVP features, settled in a `/devflow:grill-me` session on 2026-12-10. Phases B
(admin) and C (advanced buyer features) are recorded under [Later](#later) and get their own
grill-me and spec.

## Problem

A buyer today is an anonymous guest session (`ta_session`, [ADR 0012](../adr/0012-identity-service-seam.md)).
The buyer limit of 6 seats per event is bypassed by clearing cookies, an order is only reachable on
the browser that placed it, and a buyer cannot see the orders and tickets they own. The event list
shows every event in on-sale order with no way to find one: events have no date, category or city,
so a visitor cannot search or filter.

## Solution

- A visitor can register with email and password, confirm the email, sign in on several devices,
  sign out (here or everywhere), change the password and reset a forgotten one.
- Browsing and the waiting room stay open to guests. Holding seats requires a signed-in account
  with a confirmed email; the buyer limit counts per user across all devices. Signing in keeps the
  device's queue position and admission, without extending them.
- A signed-in buyer sees **My orders** (status, event, amount, date) and **My tickets** (one ticket
  per seat of a confirmed order, with a unique ticket code).
- The event list is searchable (event and venue name) and filterable (category, city, date range,
  only events with available seats), shows upcoming events by date, pages with a cursor, and keeps
  the filters in the URL. Event times are shown in the venue's local time.

## User stories

1. As a visitor, I want to register with my email and a password, so that my purchases belong to
   an account rather than a browser.
2. As a registered user, I want to confirm my email with a link, so that the system knows the
   address my tickets and messages go to is mine.
3. As an unconfirmed user, I want to request a new confirmation link, so that a lost or expired one
   does not lock me out of buying.
4. As a user, I want to sign in on several devices at once, so that I can buy on my phone and check
   my tickets on my laptop.
5. As a user, I want to sign out of this device or of every device, so that a lost or shared
   device stops having access to my account.
6. As a user who forgot their password, I want to reset it through an emailed link, so that I can
   get back into my account, and every old session stops working.
7. As a signed-in user, I want to change my password with my current one, so that my other
   sessions are signed out.
8. As a guest, I want to browse events and wait in the waiting room without an account, so that I
   only register when I actually want to buy.
9. As a guest admitted from the waiting room, I want to sign in or register when I try to hold
   seats and come back to the event page still admitted, so that signing in does not cost me my
   place.
10. As a buyer, I want the 6-seat limit to count per account across my devices, so that the limit
    is fair to other buyers.
11. As a buyer, I want my order's email to be my account's confirmed address, so that confirmations
    reach me.
12. As a signed-in user, I want to see my orders and their status, so that I know what I bought and
    what is still pending.
13. As a signed-in user, I want to see my tickets with a ticket code per seat, so that I can show
    which seats I own.
14. As a visitor, I want to search events by name and venue and filter them by category, city,
    date range and availability, so that I find the event I want quickly.
15. As a visitor, I want to share a filtered event list by its URL, so that someone else sees the
    same results.
16. As a visitor, I want event times in the venue's local time, so that the time I see is the time
    the doors open.
17. As a buyer, I want holds to be refused once an event has started, while a purchase I already
    started can still finish, so that nobody buys a ticket to a past show and nobody loses a
    purchase in progress.

## Implementation decisions

### Identity service and its schema

- Identity becomes a service in the sense of [ADR 0009](../adr/0009-per-service-schemas.md): its
  own Postgres schema `identity` with its own outbox and the tables `users`, `user_sessions`,
  `email_verification_tokens` and `password_reset_tokens`. No other service reads these tables;
  the relay publishes its outbox and the admin live feed includes it.
- A user has a normalized email (trimmed, lower-cased, unique), an argon2id password hash and a
  nullable `emailVerifiedAt`.
- Password hashing uses `@node-rs/argon2` (argon2id, prebuilt native binaries, no node-gyp).
  Passwords are 12 to 128 characters. Passwords, tokens and hashes never appear in logs (the log
  redaction policy is extended).
- Sessions are our own, stored in the database: a random token goes into the cookie and only its
  SHA-256 hash is stored, with the user, creation time, expiry (30 days, absolute) and revocation
  time. A revoked or expired session authenticates nothing. Auth.js (credentials mean JWT-only
  sessions with no server-side revocation) and Better Auth (its own tables, routes and cookie model,
  in conflict with ADR 0009 and the tRPC context) were rejected; `crypto.scrypt` was rejected as
  weaker than argon2id. A new ADR records this decision and the two-cookie model below.

### Two cookies, one `Principal`

- `ta_session` stays the **device identity**: the waiting room, admission token and guest browsing
  key on it, as today. It never grants access to an account on its own.
- `ta_auth` is the **authentication cookie** (httpOnly, Secure, SameSite=Lax): a fresh session token
  is issued on every sign-in (and the session this browser presented before is revoked), so a
  token planted before sign-in is worthless (session fixation). Sign-out revokes the current
  session; "sign out everywhere" and a password reset revoke all of the user's sessions; a password
  change revokes all but the current one.
- `IdentityService.resolve` returns `{ kind: "guest", sessionId }` or
  `{ kind: "user", sessionId, userId, email, emailVerified }`. The booking core receives the
  `Principal` and never reads identity tables; `BuyerKey = userId ?? sessionId` (ADR 0012).
- A user may hold any number of live sessions (several devices).

### Email confirmation and password reset

- Registration signs the user in at once (unconfirmed) and issues a confirmation token.
- Tokens are random, stored only as a hash, single-use:
  - email confirmation: valid 24 h; a resend issues a new token and invalidates the earlier ones;
    resend only for a signed-in, unconfirmed user, at most 1 per 60 s and 5 per 24 h per user; a
    resend for a confirmed user is a successful no-op;
  - password reset: valid 30 min; the request answers the same whether or not the email exists. A
    successful reset or password change invalidates every other unused reset token of the user in
    the same transaction, serialized per user (a user-level row lock), so a second, earlier or
    leaked link can never set the password again.
- A token is redeemed by one conditional update (unused and unexpired → mark used) in the same
  transaction as its effect (confirming the email; changing the password and revoking all
  sessions). Of concurrent redemptions exactly one succeeds; the others get the invalid-or-expired
  answer.
- Mails travel as integration events through the identity outbox (`user.verification_requested`,
  `user.password_reset_requested`, carrying the address and the link) to the mock Notification
  service, which records exactly one email notification per message, duplicates included. No real
  email is sent (MVP non-goal). The link token in the event is useless after its expiry.

### Mock mailbox

- A development view of the Notification service's recorded emails, like the live feed is an
  operator view of the outboxes: a page and a data endpoint.
- Off unless `MOCK_MAILBOX_ENABLED=true`; enabling it requires `MOCK_MAILBOX_SECRET` in the mailbox
  key format (32 to 256 visible ASCII characters, no whitespace; the same format the header and the
  form accept). `parseServerEnv` refuses to start with it enabled under **any** `VERCEL_ENV`
  (production, preview, development) or with `VERCEL` set, and the Vercel build fails with it
  enabled. A leftover secret is not checked while the mailbox is off. Enabled only in the local
  stack, `.env.test` and the isolated E2E build.
- Disabled: page and endpoint answer 404. Enabled: both serve only with the secret, compared in
  constant time; Playwright sends it as the `x-mock-mailbox-key` header, a person enters it once in
  a form that sets an httpOnly cookie. Not behind the admin login (its global 1 per 10 s limit
  would throttle E2E).

### Rate limits

- On the existing Redis rate limiter; they **fail closed** like the admin login: while Redis is
  unavailable, sign-in, registration and reset requests are refused, and signed-in sessions (in
  Postgres) keep working.
- Sign-in: 20 failures per IP per 15 min; per account, after 5 failures one attempt per minute for
  that email regardless of IP, until 15 min pass without a failure (no hard lockout: it would let
  anyone lock a victim out). Failures answer uniformly ("wrong email or password").
- Registration: 5 per IP per hour. Reset requests: 3 per email and 10 per IP per hour.
- Registering an email that already has an account is refused as such (rate-limited by IP).
  **Known trade-off:** registration can therefore reveal that an account exists for an email
  (account enumeration), accepted for a clearer sign-up. The password reset request still answers
  the same whether or not the email exists.

### Booking changes

- `booking.holdSeats` requires a `user` principal (`AUTH_REQUIRED`, tRPC `UNAUTHORIZED`) with a
  confirmed email (`EMAIL_NOT_VERIFIED`, `FORBIDDEN`), in addition to the admission token of
  **this device's** `ta_session` (unchanged, ADR 0008). Guests can no longer create holds or
  orders.
- The buyer limit (6 seats per event, held, in-checkout and sold) keys on `userId` for every device
  of the user, under the existing per-buyer advisory lock.
- `orders` gets a nullable `userId`; the order's contact email is the principal's confirmed email
  (not editable), the phone stays optional. Existing guest orders are never attached to an account,
  not even by email match.
- `EVENT_STARTED`: after `startsAt` a new `holdSeats` is refused. A hold made before the start may
  still be ordered while it is valid, and a placed order may still be paid until its existing
  payment deadline; the start shortens neither.
- Ownership: a user's holds and orders are reachable by that user on any of their devices
  (`booking.activeHold` included). Another user's (or guest's) hold, order or ticket is not
  readable or changeable: the answer is the same not-found as for a non-existent id, so existence
  is not revealed.
- New domain codes: `AUTH_REQUIRED`, `EMAIL_NOT_VERIFIED`, `EVENT_STARTED`, plus the account flow's
  `INVALID_CREDENTIALS`, `TOKEN_INVALID`, `RATE_LIMITED`.

### Sign-in during the waiting room

- Signing in neither clears nor extends the device's queue position or admission: the Redis queue
  is not touched.
- An admitted guest who presses "hold" is sent to sign-in or registration with a return URL; the
  seat selection is kept in the browser and is **not** a hold (anyone may take those seats
  meanwhile). On return the event page re-checks the admission (`queue.status`) and the selected
  seats' availability; an expired admission or reaped slot sends the buyer back to the queue room
  with a clear message, and taken seats are dropped from the selection with a message. An
  unconfirmed account sees "confirmation needed" with the resend button where the hold would be.
- The event-linked sign-in, registration and email-confirmation flow (the pages reached from an
  event with its return URL, including the "confirmation needed" view) keeps the normal waiting
  room polling of `queue.status` every 3 s for that event, so the device's active slot is not
  reaped as idle while the buyer signs in. This heartbeat only keeps an existing slot alive: it
  never resets or extends the admission's 30-minute expiry, never re-admits, and never revives an
  expired or revoked admission or a reaped slot (exactly as `queue.status` behaves today). When
  the polling reports that the buyer is no longer admitted, the flow continues, and the return to
  the event page leads to the queue room with the message above.

### My orders and my tickets

- New procedures for the signed-in user only: my orders (status, event name, total and currency,
  placed at) and my tickets (one per order line of a `CONFIRMED` order: event, time, section, row,
  seat, ticket code). Pages under `/[locale]/account/...`, in both message files.
- A ticket code is a random, unguessable code per order line, generated at placement, unique, shown
  only once the order is confirmed.

### Events, time zones, search

- `Event` gains `startsAt` (timestamptz) and `category` (enum `CONCERT`, `THEATRE`, `SPORT`,
  `OTHER`); `Venue` gains `city` and `timeZone` (IANA name). The seed and the load-test fixture fill
  them; the seed adds enough events (several categories, cities and dates) for the filters to
  matter.
- Times are stored in UTC and shown in the venue's time zone with its abbreviation, formatted for
  the page's locale. A new ADR records this.
- `events.list` input: optional `q` (event or venue name, case- and accent-insensitive via
  Postgres `unaccent`), `category`, `city`, `from` / `to` (local calendar dates `YYYY-MM-DD`,
  inclusive, compared with the event's date in its venue's time zone), `availableOnly`, `cursor`.
  Output: `{ items, nextCursor }`, 20 per page, ordered by `(startsAt, id)`; the cursor is opaque,
  encodes both, and an invalid one is a `BAD_REQUEST` naming the field. Only events with
  `startsAt > now` are listed; there is no past-events filter, and a past event's page stays
  reachable by link.
- "Available": the event has a seat that is `AVAILABLE`, or `HELD` with its hold expired
  (`holdExpiresAt ≤ now`, booking's lazy-expiry rule). `IN_CHECKOUT` is not available. Independent
  of on-sale; a snapshot, advisory only: Postgres decides at hold time.
- Catalog cache ([ADR 0030](../adr/0030-catalog-read-through-cache.md)): only the unfiltered first
  page is cached (under a new key, since the shape changes); filtered queries read Postgres.
  `events.get` also returns `startsAt`, `category`, `city` and `timeZone`.
- The list page keeps the filters in the URL query string; the home page's featured events use the
  same procedure.

### Deployment check of the native package

- Node: the gate. Docker: `verify:e2e` and the local stack. Vercel: a tooling test asserts that the
  production build's file tracing includes the `@node-rs/argon2` linux-x64-gnu binary; the
  deployment runbook gets a manual first-deploy check of sign-in on Vercel.

## Testing decisions

Tests observe behaviour through four seams, on real Postgres and Redis (ADR 0010); only time,
randomness and the network are replaced, never our own modules.

1. **tRPC API over the wire** (the main seam, existing `wireFetch` pattern): account procedures,
   `events.list`, my orders / my tickets, and `booking.*` with the new rules. Cookies are observed
   in response headers and through `proxy`, as the admin login tests do.
2. **`BookingService` public surface**: only what the API cannot prove deterministically, the
   per-user limit under concurrent holds from several sessions, and the `EVENT_STARTED` boundary
   for hold and `placeOrder`.
3. **The worker's Notification consumer**: one identity event yields exactly one mock email record,
   duplicates included (prior art: the confirmation notification tests).
4. **Playwright E2E** (`verify:e2e`), one path: as a guest join the queue and get admitted, pick
   seats, press hold, register, confirm through the mock mailbox while the flow keeps polling the
   queue, return still admitted, hold, check out, see the confirmed order under My orders and its
   tickets under My tickets.

### Acceptance criteria

- Registration, sign-in, sign-out, sign-out everywhere, password change, confirmation, resend and
  reset behave as decided above, each refusal with its domain code (seam 1).
- `ta_session` alone authenticates nothing: a request with a valid `ta_session` and no or an
  invalid `ta_auth` is a guest (seam 1).
- Every sign-in issues a new `ta_auth`; a token from before sign-in does not authenticate (seam 1).
- An auth token revoked by sign-out, sign-out everywhere, password change (other sessions) or
  password reset (all sessions) is never accepted again, on any procedure (seam 1).
- Two concurrent redemptions of one confirmation or reset token (seam 1):
  - a valid, unused token: exactly one request succeeds, the other gets `TOKEN_INVALID`;
  - an expired or already used token: neither request succeeds, both get `TOKEN_INVALID`.
- Two reset tokens A and B of one user (seam 1): after a reset with B, or after a password change,
  A is `TOKEN_INVALID`; concurrent redemptions of A and B: exactly one succeeds, the other gets
  `TOKEN_INVALID`.
- Rate limits answer `RATE_LIMITED` at the decided thresholds, and fail closed when Redis is
  unavailable while a signed-in session keeps working (seam 1).
- A guest's `holdSeats` is `AUTH_REQUIRED`, an unconfirmed user's `EMAIL_NOT_VERIFIED` (seam 1).
- The buyer limit counts per user across two sessions, also under concurrent holds (seams 1, 2).
- Another user's (or a guest's) hold, order or ticket cannot be read, released, ordered or listed:
  the answer equals the one for a non-existent id (seam 1).
- After `startsAt`, `holdSeats` is `EVENT_STARTED`, while `placeOrder` on a hold made before the
  start and payment within the existing deadline still succeed (seam 2).
- Signing in keeps the device's queue position and admission and does not extend either (seam 1).
- An admission that expires while the buyer signs in: back on the event page `queue.status` no
  longer reports `ADMITTED` and `holdSeats` is refused, with no hold created (dedicated API test,
  seam 1).
- Heartbeat during the sign-in flow (seam 1, with the clock controlled): an admitted session that
  keeps polling `queue.status` past 90 s while signing in keeps its active slot (the reaper does
  not free it), and its admission's expiry is unchanged by the polling and by the sign-in. Polling
  after the admission expired, after a revocation, or after the slot was reaped never reports
  `ADMITTED` again and issues no new admission token.
- Registering an already registered email reports it as taken (the accepted enumeration
  trade-off), while a reset request answers identically for a known and an unknown email (seam 1).
- My orders and my tickets list exactly the signed-in user's orders and confirmed seats; ticket
  codes are unique and appear only for confirmed orders (seam 1).
- `events.list` search, each filter, their combination, the time-zone date boundary,
  `availableOnly` with an expired hold, `IN_CHECKOUT` and sold-out events, the past-event cut-off,
  and stable cursor paging over events with identical `startsAt` (seam 1).
- Each identity mail event yields exactly one mock email record under duplicate delivery (seam 3).
- Mock mailbox: 404 when disabled, refused without the secret, `parseServerEnv` refuses it under
  any `VERCEL_ENV`; a tooling test asserts the deploy configuration does not enable it (seam 1 and
  tooling tests).
- The production build's file tracing contains the `@node-rs/argon2` linux-x64-gnu binary
  (tooling test).
- The E2E path of seam 4 passes, including the guest queue → sign-in → still admitted step.
- Every new text exists in `en.json` and `hu.json`.

## Out of scope

- Admin by user roles; the admin login stays `ADMIN_PASSWORD` in this phase.
- Real email delivery; OAuth or social sign-in; two-factor authentication.
- Attaching past guest orders to an account.

## Later

Recorded so they are not lost; **no tickets are created from this section** now.

- **Phase B, admin:** user roles; event administration (create, edit, cancel); seat management
  (releasing a hold, locking seats for technical reasons).
- **Phase C, advanced buyer features:** customer cancellation and refund; waiting list for
  sold-out events; favourites and notifications; adjacent seat suggestions.
- One queue position per user across devices (today one per device, a known limitation).
- QR code, PDF and wallet tickets.
- Email change and account deletion (GDPR).
- Full-text search (`tsvector`).
- A verified sign-in on an actual Vercel deployment.

## Tickets

- `issues/81`: event dates, categories, cities and time zones.
- `issues/82`: event search and filters (blocked by 81).
- `issues/83`: register, sign in, sign out.
- `issues/84`: sign-in and registration rate limits (blocked by 83).
- `issues/85`: email confirmation (blocked by 83).
- `issues/86`: E2E runner passes the mock mailbox settings (`ready-for-human`: protected runner).
- `issues/87`: mock mailbox (blocked by 85, 86).
- `issues/88`: password reset, password change, sign out everywhere (blocked by 84, 85).
- `issues/89`: buying requires a confirmed account, existing E2E moved to confirmed buyers
  (blocked by 83, 85, 87).
- `issues/90`: no new holds after the event starts (blocked by 81, 89).
- `issues/91`: sign in from the waiting room (blocked by 85, 89).
- `issues/92`: my orders and my tickets (blocked by 81, 89).
- `issues/93`: account purchase end to end, and the Vercel check (blocked by 82, 87, 88, 90, 91,
  92).

The checks the spec calls tooling tests (argon2 file tracing, mailbox absent from the deploy
configuration) live beside the web app's deploy configuration tests, because the tooling folder is
protected.
