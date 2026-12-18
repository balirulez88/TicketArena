-- Password reset (ticket 88): a reset request is ordered against registrations and password writes
-- by Postgres's own transaction visibility instead of `identity.account_event_seq` and the address
-- lock (ADR 0033). The intake records `pg_current_snapshot()` (the request snapshot) and takes no
-- lock; every account writer records its transaction id (the account write xid), and the consumer
-- issues a link only when both the registration and the last password write are visible in the
-- request's snapshot, that is: committed before the request was recorded.
--
-- A new migration on top of 20261218190000 rather than an edit of it: preview databases may have
-- applied that one, and `prisma migrate deploy` never re-applies a recorded migration, so only a
-- migration of its own moves them forward without a reset.
--
-- Transaction: `prisma migrate deploy` sends a migration statement by statement, so it opens its own;
-- a failure leaves none of it applied (`prisma migrate resolve --rolled-back`, then deploy again).
-- Locking: the first ALTER TABLE takes ACCESS EXCLUSIVE on `identity.users` until COMMIT. Neither
-- ADD COLUMN rewrites the table (a constant default is stored once, a nullable column has none);
-- only the UPDATE of users whose password was already changed and the DROP COLUMNs touch it.

BEGIN;

-- `createdXid`: the registration's transaction id. Every user that exists now committed before any
-- request snapshot can be taken (the snapshots are recorded only by code deployed after this
-- migration), so they get the frozen transaction id 2, which is below every snapshot's `xmin` and so
-- visible in every snapshot. It is given as the ADD COLUMN default, which Postgres stores once
-- instead of rewriting the table, and then replaced by `pg_current_xact_id()`, so every later insert
-- (the previous web's registrations during the cutover included, which name no such column) gets
-- its own transaction's id from the database itself.
ALTER TABLE "identity"."users" ADD COLUMN "createdXid" XID8 NOT NULL DEFAULT '2'::xid8;
ALTER TABLE "identity"."users" ALTER COLUMN "createdXid" SET DEFAULT pg_current_xact_id();

-- `passwordChangedXid`: the last reset's or change's transaction id, null while the password is the
-- one chosen at registration. A password already changed is marked as changed before every request.
ALTER TABLE "identity"."users" ADD COLUMN "passwordChangedXid" XID8;
UPDATE "identity"."users" SET "passwordChangedXid" = '2'::xid8 WHERE "passwordChangedSeq" IS NOT NULL;

ALTER TABLE "identity"."users" DROP COLUMN "createdSeq", DROP COLUMN "passwordChangedSeq";
DROP SEQUENCE "identity"."account_event_seq";

COMMIT;
