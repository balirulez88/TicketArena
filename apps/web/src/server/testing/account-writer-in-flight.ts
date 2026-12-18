import type { PrismaClient } from "@ticketarena/db";

// Test-only: makes a reset request's intake run while an account writer of its address is truly in
// flight, deterministically. A table held in SHARE mode lets the writer run up to its first write of
// that table and wait there with its transaction open and its transaction id taken (ADR 0033: the
// account write xid); the intake then runs to completion within a short bound, and only then is the
// table let go and the writer commits. Real Postgres; nothing is faked.

/** The account tables a test holds a writer on: each is one a production account writer writes. */
export type AccountWriterTable = "identity.users" | "identity.email_verification_tokens";

/** Settles only if the writer finishes, which a writer that must wait on the table must not do. */
function finishedEarly(writer: Promise<unknown>, table: string): Promise<never> {
  return writer.then(
    () => {
      throw new Error(`the writer finished before it waited on ${table}`);
    },
    (error: unknown) => {
      throw new Error(`the writer failed before it waited on ${table}`, { cause: error });
    },
  );
}

// The writer is a production transaction under Prisma's 5 s default timeout and is open through
// both budgets, so they stay well below it: a slow host fails here with a clear message instead.
const POLL_BUDGET_MS = 1_500;

/** How long the intake may take while the writer is held: it waits on no account writer. */
export const INTAKE_BUDGET_MS = 2_000;

/**
 * Waits until a session of the test database waits for a lock on the table while it already has a
 * transaction id: the writer has written (or row-locked) an account row and not committed.
 */
async function writerWaitingOn(db: () => PrismaClient, table: AccountWriterTable): Promise<void> {
  const deadline = performance.now() + POLL_BUDGET_MS;
  while (performance.now() < deadline) {
    const [row] = await db().$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting
      FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE l.locktype = 'relation' AND NOT l.granted AND l.relation = to_regclass(${table})
        AND a.datname = current_database() AND a.backend_xid IS NOT NULL`;
    if ((row?.waiting ?? 0) > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no writer with a transaction id waited on ${table}`);
}

/** The intake's result, or a failure when it is still running after `INTAKE_BUDGET_MS`. */
async function withinBudget<I>(intake: Promise<I>): Promise<I> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timed out">((resolve) => {
    timer = setTimeout(() => resolve("timed out"), INTAKE_BUDGET_MS);
  });
  try {
    const result = await Promise.race([intake.then((value) => ({ value })), timedOut]);
    if (result === "timed out") {
      throw new Error("the intake waited on an account writer in flight");
    }
    return result.value;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Holds `table` in SHARE mode, starts `writer` and waits until it waits to write the table with its
 * transaction id taken, then runs `intake`, which must finish within `INTAKE_BUDGET_MS` while the
 * writer is still uncommitted, and only then lets the table go so the writer commits. Resolves to
 * both results; everything started is awaited before a failure is thrown.
 */
export async function intakeWhileWriterInFlight<W, I>(
  db: () => PrismaClient,
  table: AccountWriterTable,
  writer: () => Promise<W>,
  intake: () => Promise<I>,
): Promise<[W, I]> {
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let lockTaken = (): void => undefined;
  const taken = new Promise<void>((resolve) => {
    lockTaken = resolve;
  });
  const held = db().$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`LOCK TABLE ${table} IN SHARE MODE`);
      lockTaken();
      await released;
    },
    { maxWait: 10_000, timeout: 60_000 },
  );
  const started: Promise<unknown>[] = [held];
  try {
    await Promise.race([taken, finishedEarly(held, "taking the table lock")]);
    const w = writer();
    started.push(w);
    await Promise.race([writerWaitingOn(db, table), finishedEarly(w, table)]);
    const i = intake();
    started.push(i);
    const intakeResult = await withinBudget(i);
    release();
    await held;
    return [await w, intakeResult];
  } finally {
    release();
    await Promise.allSettled(started);
  }
}
