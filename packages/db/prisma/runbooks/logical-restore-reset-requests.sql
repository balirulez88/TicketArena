-- Run once after a logical restore (pg_dump/pg_restore, a provider move) into a new cluster, with
-- the web app and the worker both stopped until this transaction commits (ADR 0033,
-- docs/database/index.md). Safe to run again: a second run changes nothing.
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
