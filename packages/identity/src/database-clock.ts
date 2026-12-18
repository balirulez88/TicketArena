import type { TransactionClient } from "@ticketarena/db";

/**
 * Reads the time the reset-request ordering is decided on. Every timestamp that ordering compares
 * (a request's time, `users.createdAt`, `users.passwordChangedAt`) and the request's 30-minute
 * window come from this one clock, so clock skew between web and worker instances cannot reorder a
 * request against a registration, a reset or a change (ADR 0033). Injectable so a test can pin it.
 */
export type DatabaseClock = (db: Pick<TransactionClient, "$queryRaw">) => Promise<Date>;

/**
 * Postgres's own clock. `clock_timestamp()`, not `now()`: inside a transaction `now()` is the
 * transaction's start, and a time read after waiting for a lock must not predate the wait.
 */
export const postgresClock: DatabaseClock = async (db) => {
  const rows = await db.$queryRaw<{ readonly at: Date }[]>`SELECT clock_timestamp() AS at`;
  const at = rows[0]?.at;
  if (at === undefined) {
    throw new Error("postgresClock: SELECT clock_timestamp() returned no row");
  }
  return at;
};
