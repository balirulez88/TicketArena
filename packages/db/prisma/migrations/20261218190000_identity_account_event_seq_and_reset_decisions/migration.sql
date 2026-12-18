-- Transaction: `prisma migrate deploy` sends a migration to Postgres statement by statement, not
-- as one implicit transaction, so this script opens its own. Without it each ALTER TABLE would
-- release its lock on `identity.users` when it finished, registrations would interleave with the
-- backfill, and a failure part-way would leave a half-applied schema. With it a failure leaves
-- nothing applied (recover with `prisma migrate resolve --rolled-back`, then deploy again).
--
-- Locking: the first ALTER TABLE takes ACCESS EXCLUSIVE on `identity.users`, held until COMMIT:
-- through both full-table backfill UPDATEs and the full-table scan of SET NOT NULL. Sign-ins,
-- registrations and every other statement on `identity.users` wait for all of it, so run it when
-- registrations are quiet.
--
-- Password reset (ticket 88): one transaction decides each reset request, and one sequence orders a
-- request against the account changes that rule it out (ADR 0033).
--
-- `identity.account_event_seq` stamps every reset request at intake (`requestSeq`), every
-- registration (`users.createdSeq`) and every password write (`users.passwordChangedSeq`), each in
-- its own statement or transaction. Unlike two `timestamptz(3)` values it never ties, so a request
-- and a change within one millisecond still have one order. `passwordChangedSeq` replaces
-- `passwordChangedAt`, which nothing compares any more.
--
-- The link-less outcomes table becomes the one decision table of every request, the issued ones
-- included: one row per request id, so a request can only ever have one final outcome.

BEGIN;

-- CreateSequence
CREATE SEQUENCE "identity"."account_event_seq";

-- The default is set apart from ADD COLUMN: a volatile default given there would number the existing
-- rows in physical order. They stay NULL for the backfill below, which numbers them in registration
-- order; every registration after COMMIT is stamped by the default.
ALTER TABLE "identity"."users" ADD COLUMN "createdSeq" BIGINT;
ALTER TABLE "identity"."users"
    ALTER COLUMN "createdSeq" SET DEFAULT nextval('"identity"."account_event_seq"'::regclass);
ALTER TABLE "identity"."users" ADD COLUMN "passwordChangedSeq" BIGINT;

-- Existing users take their numbers from the sequence itself, in registration order, then those
-- whose password was already changed take one after every registration, in the order of their
-- changes. Taking them with `nextval` rather than counting rows means no backfilled number can equal
-- one the sequence gives out later. Each ordered subquery is evaluated before its outer `nextval`.
UPDATE "identity"."users" AS u SET "createdSeq" = numbered.seq
FROM (
    SELECT ordered."id", nextval('"identity"."account_event_seq"'::regclass) AS seq
    FROM (
        SELECT "id" FROM "identity"."users"
        WHERE "createdSeq" IS NULL
        ORDER BY "createdAt", "id"
    ) AS ordered
) AS numbered
WHERE u."id" = numbered."id";

UPDATE "identity"."users" AS u SET "passwordChangedSeq" = numbered.seq
FROM (
    SELECT ordered."id", nextval('"identity"."account_event_seq"'::regclass) AS seq
    FROM (
        SELECT "id" FROM "identity"."users"
        WHERE "passwordChangedAt" IS NOT NULL
        ORDER BY "passwordChangedAt", "id"
    ) AS ordered
) AS numbered
WHERE u."id" = numbered."id";

-- No `setval`: both backfills took their numbers with `nextval`, so the sequence already stands past
-- every number they gave out, and nothing else can take one before COMMIT (the sequence is new and
-- `identity.users` is locked). A `setval` could only ever move it back.

ALTER TABLE "identity"."users" ALTER COLUMN "createdSeq" SET NOT NULL;

ALTER TABLE "identity"."users" DROP COLUMN "passwordChangedAt";

-- RenameTable: every outcome of a request, `issued` included, in one row keyed by its id.
ALTER TABLE "identity"."password_reset_request_outcomes" RENAME TO "password_reset_request_decisions";
ALTER TABLE "identity"."password_reset_request_decisions"
    RENAME CONSTRAINT "password_reset_request_outcomes_pkey" TO "password_reset_request_decisions_pkey";
ALTER INDEX "identity"."password_reset_request_outcomes_decidedAt_idx"
    RENAME TO "password_reset_request_decisions_decidedAt_idx";
ALTER TABLE "identity"."password_reset_request_decisions"
    DROP CONSTRAINT "password_reset_request_outcomes_outcome_check",
    ADD CONSTRAINT "password_reset_request_decisions_outcome_check"
        CHECK ("outcome" IN ('issued', 'no_account', 'password_changed', 'expired'));

-- A link issued before this migration took its request's id as its token's id: record it as that
-- request's decision. On a database where an earlier version of this change ran, a request can
-- have both a link-less outcome and an issued link; that version treated the link as the decision,
-- so `issued` takes precedence over the link-less row.
INSERT INTO "identity"."password_reset_request_decisions" ("requestId", "outcome", "decidedAt")
SELECT "id", 'issued', "createdAt" FROM "identity"."password_reset_tokens"
ON CONFLICT ("requestId") DO UPDATE SET "outcome" = 'issued', "decidedAt" = EXCLUDED."decidedAt";

COMMIT;
