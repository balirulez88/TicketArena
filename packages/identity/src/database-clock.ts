import type { TransactionClient } from "@ticketarena/db";

/**
 * Reads the time a reset link's 30 minutes run on. Every time that window compares comes from this
 * one clock: the request's time (`occurredAt`, read at intake, from which `expiresAt` is set), the
 * background step's processing time (a request processed 30 minutes or more after it is `expired`),
 * and the redemption's two expiry checks (the unlocked filter before any argon2 work, and the
 * conditional UPDATE under the user lock). Clock skew between web and worker instances therefore
 * cannot lengthen or shorten a link (ADR 0033). The order of a request against registrations and
 * password writes is not a time at all: it is Postgres's transaction visibility (the request
 * snapshot). Injectable so a test can pin it.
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
