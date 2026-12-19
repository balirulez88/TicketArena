-- Run once after a logical restore, as its step 3 with restore-invalidate-reset-tokens.sql, with
-- the web app and the worker both stopped, before either starts again (ADR 0033,
-- docs/database/index.md). Safe to run again: a second run changes nothing.
-- Point-in-time restore of the identity database is not supported until ticket 94 is closed; do not
-- start one (issues/94-point-in-time-restore-recovery-for-every-consumer.md).
--
-- Why: a restore brings back each user session's "revokedAt" as it was at the restore point, so a
-- session ended after it (a sign-out, a sign-out everywhere, or the revocations of a password reset
-- or change) and not yet expired would authenticate again. The database cannot tell those sessions
-- from ones nobody ended, so it ends every live session (not revoked, not expired on Postgres's
-- clock), like revokeUserSessions; the web refuses a revoked session and its user signs in again.
-- The web app checks expiry on its own clock, but it starts only after this runbook, minutes later
-- (a deploy). That gap absorbs a clock skew between Postgres's now() and the
-- app's clock: a session left alone here because it had expired on Postgres's clock is expired
-- on the app's clock too by then, unless the app's clock lags Postgres's by more than the gap.
--
-- Run it only as:
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f packages/db/prisma/runbooks/restore-revoke-sessions.sql
-- ON_ERROR_STOP makes a failed statement stop psql with a non-zero exit code, nothing committed;
-- no `-1`: this file has its own BEGIN/COMMIT. Start the apps only when psql exited 0 and this
-- check query returns 0:
--   SELECT count(*) AS live_user_sessions FROM "identity"."user_sessions" WHERE "revokedAt" IS NULL AND "expiresAt" > now();
BEGIN;
UPDATE "identity"."user_sessions" SET "revokedAt" = now()
  WHERE "revokedAt" IS NULL AND "expiresAt" > now();
COMMIT;
