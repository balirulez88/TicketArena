-- Run once after a logical restore (pg_dump/pg_restore, a provider move) into a new cluster, with
-- the web app and the worker both stopped until this transaction commits (ADR 0033,
-- docs/database/index.md). Safe to run again: a second run changes nothing.
--
-- Run it only as:
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f packages/db/prisma/runbooks/logical-restore-reset-requests.sql
-- Without ON_ERROR_STOP psql reads on after a failed statement, the COMMIT below then only rolls
-- back, and psql still exits 0. With it, a failure stops psql with a non-zero exit code and nothing
-- is committed. No `-1`/`--single-transaction`: this file has its own BEGIN/COMMIT. Restart the
-- apps only when psql exited 0 and this check query (the same as in docs/database/index.md)
-- returns 0 and 0: the database is then in the state this runbook commits, which is safe to
-- restart on.
--   SELECT (SELECT count(*) FROM "identity"."users" WHERE "createdXid" <> '2'::xid8 OR "passwordChangedXid" <> '2'::xid8) AS unfrozen_accounts, (SELECT count(*) FROM "identity"."outbox_events" e WHERE e."eventType" = 'user.password_reset_request_received' AND NOT EXISTS (SELECT 1 FROM "identity"."password_reset_request_decisions" d WHERE d."requestId" = e."id") AND NOT EXISTS (SELECT 1 FROM "identity"."password_reset_tokens" t WHERE t."id" = e."id")) AS undecided_requests;
BEGIN;
-- Guard against a writer left running: an intake still open would commit its outbox row after the
-- INSERT below read the table, and a registration or password change committing after an intake's
-- snapshot would then look committed at request time. EXCLUSIVE mode waits for open writers of
-- both tables and blocks new ones until COMMIT; reads still run.
LOCK TABLE "identity"."users", "identity"."outbox_events" IN EXCLUSIVE MODE;
UPDATE "identity"."users" SET "createdXid" = '2'::xid8;
UPDATE "identity"."users" SET "passwordChangedXid" = '2'::xid8
  WHERE "passwordChangedXid" IS NOT NULL;
INSERT INTO "identity"."password_reset_request_decisions" ("requestId", "outcome", "decidedAt")
SELECT e."id", 'expired', clock_timestamp()
FROM "identity"."outbox_events" e
WHERE e."eventType" = 'user.password_reset_request_received'
  AND NOT EXISTS (SELECT 1 FROM "identity"."password_reset_request_decisions" d
                  WHERE d."requestId" = e."id")
  AND NOT EXISTS (SELECT 1 FROM "identity"."password_reset_tokens" t WHERE t."id" = e."id");
COMMIT;
