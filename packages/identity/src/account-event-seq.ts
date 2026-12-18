import type { TransactionClient } from "@ticketarena/db";

/**
 * Takes the next place in `identity.account_event_seq`, the one sequence that orders a reset request
 * against the account changes that rule it out: every request at intake (`requestSeq`), every
 * registration (`users.createdSeq`, the insert's default) and every password write
 * (`users.passwordChangedSeq`, under the user lock) take one (ADR 0033). Unlike two timestamps in one
 * millisecond, two places never tie. A sequence is not transactional: a place taken by a transaction
 * that rolls back is simply never used.
 */
export async function nextAccountEventSeq(
  db: Pick<TransactionClient, "$queryRaw">,
): Promise<bigint> {
  const rows = await db.$queryRaw<{ readonly seq: bigint }[]>`
    SELECT nextval('"identity"."account_event_seq"'::regclass) AS seq`;
  const seq = rows[0]?.seq;
  if (seq === undefined) {
    throw new Error("nextAccountEventSeq: nextval returned no row");
  }
  return seq;
}
