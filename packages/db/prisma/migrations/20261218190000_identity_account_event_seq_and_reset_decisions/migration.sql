-- Locking: the whole script runs as one transaction, and its first ALTER TABLE takes ACCESS EXCLUSIVE
-- on `identity.users` until it commits, so sign-ins and registrations wait for it. It is brief (one
-- UPDATE per backfill), but run it when registrations are quiet.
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

-- CreateSequence
CREATE SEQUENCE "identity"."account_event_seq";

-- The default comes first, so a registration is stamped from the sequence the moment the column
-- exists; only the rows already there are left NULL for the backfill. (A volatile default given in
-- ADD COLUMN itself would number the existing rows in physical order instead.)
ALTER TABLE "identity"."users" ADD COLUMN "createdSeq" BIGINT;
ALTER TABLE "identity"."users"
    ALTER COLUMN "createdSeq" SET DEFAULT nextval('"identity"."account_event_seq"'::regclass);
ALTER TABLE "identity"."users" ADD COLUMN "passwordChangedSeq" BIGINT;

-- Existing users take their numbers from the sequence itself, in registration order, then those
-- whose password was already changed take one after every registration, in the order of their
-- changes. Taking them with `nextval` rather than counting rows means no backfilled number can equal
-- one a registration already took. Each ordered subquery is evaluated before its outer `nextval`.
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

-- Every request recorded from now on takes a higher number than both backfills. `nextval` already
-- leaves the sequence there; this pins it and never moves it back.
SELECT setval(
    '"identity"."account_event_seq"',
    GREATEST(
        (SELECT last_value FROM "identity"."account_event_seq"),
        COALESCE((SELECT max(GREATEST("createdSeq", COALESCE("passwordChangedSeq", 0))) FROM "identity"."users"), 1)
    )
);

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
-- request's decision.
INSERT INTO "identity"."password_reset_request_decisions" ("requestId", "outcome", "decidedAt")
SELECT "id", 'issued', "createdAt" FROM "identity"."password_reset_tokens"
ON CONFLICT ("requestId") DO NOTHING;
