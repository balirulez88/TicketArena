import type { TransactionClient } from "@ticketarena/db";

/**
 * `identity.account_event_seq` is the one sequence that orders a reset request against the account
 * changes that rule it out: every request at intake (`requestSeq`), every registration
 * (`users.createdSeq`) and every password write (`users.passwordChangedSeq`) take a place in it
 * (ADR 0033). Unlike two timestamps in one millisecond, two places never tie.
 *
 * A place alone orders when it was handed out, not when its transaction commits: a registration or
 * password write could take a smaller place than a request and commit only after the consumer has
 * looked at the account. The address lock closes that gap. Every place is taken under a
 * transaction-scoped advisory lock on the normalized address: shared by account writers, exclusive
 * by the request's intake. The intake's exclusive lock waits for every writer of the address still
 * in flight, and each of them took its place while holding the shared lock, so when the request
 * takes its place every smaller place of its address has committed; a writer that starts later
 * waits for the intake and takes a larger one.
 *
 * Lock order: the user row, then a session row, then the address lock, taken last so it lives only
 * until the writer commits. The intake takes the address lock alone, so no cycle is possible, with
 * one exception: a 64-bit hash collision between an address key and a request-claim key (the
 * consumer's `password_reset_request:` lock, taken before a user row) could form a cycle. Postgres's
 * deadlock detector breaks it by aborting one transaction, and the consumer retries. A place taken
 * by a transaction that rolls back is simply never used.
 *
 * Both functions take the address lock before `nextval`, never after: a place taken before the lock
 * could be smaller than a request's and still be uncommitted when that request's intake gets the
 * exclusive lock, which is exactly the gap the lock closes. The overlap tests make a writer and an
 * intake meet at the lock; they do not catch the two steps being swapped.
 */
function addressKey(normalizedEmail: string): string {
  return `account_email:${normalizedEmail}`;
}

async function nextval(tx: Pick<TransactionClient, "$queryRaw">): Promise<bigint> {
  const rows = await tx.$queryRaw<{ readonly seq: bigint }[]>`
    SELECT nextval('"identity"."account_event_seq"'::regclass) AS seq`;
  const seq = rows[0]?.seq;
  if (seq === undefined) {
    throw new Error("account event sequence: nextval returned no row");
  }
  return seq;
}

/**
 * An account change's place (`createdSeq` of a registration, `passwordChangedSeq` of a reset or
 * change), taken under the address lock in shared mode. Call it inside the writer's transaction,
 * after its other locks and as late as possible: the lock is held until that transaction ends, and
 * a reset request of the address waits for it.
 */
export async function nextAccountChangeSeq(
  tx: Pick<TransactionClient, "$executeRaw" | "$queryRaw">,
  normalizedEmail: string,
): Promise<bigint> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock_shared(hashtextextended(${addressKey(normalizedEmail)}, 0))`;
  return nextval(tx);
}

/**
 * A reset request's place (`requestSeq`), taken under the address lock in exclusive mode, which
 * waits for every account writer of the address in flight. Call it in the intake's own short
 * transaction, the same for every address, known or not, so the path tells nothing about it.
 */
export async function nextResetRequestSeq(
  tx: Pick<TransactionClient, "$executeRaw" | "$queryRaw">,
  normalizedEmail: string,
): Promise<bigint> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${addressKey(normalizedEmail)}, 0))`;
  return nextval(tx);
}
