import type { TransactionClient } from "@ticketarena/db";

/**
 * The request snapshot: `pg_current_snapshot()` as text (`xmin:xmax:xip,…`), read at a reset
 * request's intake. It names exactly the transactions that had committed when the request was
 * recorded, so the consumer, however much later it runs, decides the request on the account as
 * committed then (ADR 0033): a link only when the registration's and the last password write's
 * transaction ids (the account write xids, `users.createdXid` and `users.passwordChangedXid`) are
 * visible in it (`pg_visible_in_snapshot`). A writer still running at the snapshot, or started after
 * it, is not visible, whenever it commits.
 *
 * Reading it takes no lock and waits for nothing: the intake's path, and so its timing, is the same
 * whatever account writer of the address is in flight. The ids are 64-bit (`xid8`), so they never
 * wrap around.
 */
export async function currentRequestSnapshot(
  tx: Pick<TransactionClient, "$queryRaw">,
): Promise<string> {
  const rows = await tx.$queryRaw<{ readonly snapshot: string }[]>`
    SELECT pg_current_snapshot()::text AS snapshot`;
  const snapshot = rows[0]?.snapshot;
  if (snapshot === undefined) {
    throw new Error("request snapshot: pg_current_snapshot() returned no row");
  }
  return snapshot;
}

/**
 * Records the current transaction as the user's last password write (`users.passwordChangedXid`)
 * together with the new hash. Call it in the reset's or change's transaction, under the user lock: a
 * reset request whose snapshot does not see this transaction issues no link.
 */
export async function writePassword(
  tx: Pick<TransactionClient, "$executeRaw">,
  userId: string,
  passwordHash: string,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE "identity"."users"
    SET "passwordHash" = ${passwordHash}, "passwordChangedXid" = pg_current_xact_id()
    WHERE "id" = ${userId}::uuid`;
}
