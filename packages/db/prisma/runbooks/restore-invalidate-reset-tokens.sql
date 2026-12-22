-- Run once after a logical restore, as its step 4, with the web app and the worker both stopped,
-- before either starts again (ADR 0033, docs/database/index.md). Safe to run again: a second run
-- changes nothing.
-- Point-in-time restore of the identity database is not supported until ticket 94 is closed; do not
-- start one (issues/94-point-in-time-restore-recovery-for-every-consumer.md).
--
-- Why: a restore brings back each reset token's "usedAt" and "invalidatedAt" as they were at the
-- restore point, so a link redeemed or revoked after it, and not yet expired, would be usable
-- again. The database cannot tell those links from ones nobody touched, so every still usable link
-- (not used, not invalidated, not expired on Postgres's clock) is invalidated; the web refuses it as
-- TOKEN_INVALID and offers "Request a new link".
--
-- Run it only as:
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f packages/db/prisma/runbooks/restore-invalidate-reset-tokens.sql
-- ON_ERROR_STOP makes a failed statement stop psql with a non-zero exit code, nothing committed;
-- no `-1`: this file has its own BEGIN/COMMIT. Start the apps only when psql exited 0 and this
-- check query returns 0:
--   SELECT count(*) AS usable_reset_tokens FROM "identity"."password_reset_tokens" WHERE "usedAt" IS NULL AND "invalidatedAt" IS NULL AND "expiresAt" > now();
BEGIN;
UPDATE "identity"."password_reset_tokens" SET "invalidatedAt" = now()
  WHERE "usedAt" IS NULL AND "invalidatedAt" IS NULL AND "expiresAt" > now();
COMMIT;
