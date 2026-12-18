import type { PrismaClient } from "@ticketarena/db";
import { normalizeEmail } from "@ticketarena/identity";

// Test-only: makes a reset request's intake and an account change of the same address truly
// overlap, deterministically. A table held in SHARE mode lets the first party run up to its first
// write of that table and wait there with its transaction open; the second party then starts, and
// the test waits until it waits on the address's advisory lock (ADR 0033) before letting the table
// go. Real Postgres; nothing is faked.

/** Settles only if the request finishes, which a request that must wait on a lock must not do. */
function finishedEarly(request: Promise<unknown>, what: string): Promise<never> {
  return request.then(
    () => {
      throw new Error(`the request finished before it waited on ${what}`);
    },
    (error: unknown) => {
      throw new Error(`the request failed before it waited on ${what}`, { cause: error });
    },
  );
}

// Both waits together stay well below Prisma's 5 s default transaction timeout: the parties are
// production transactions that keep the default, and the first one is open through both waits, so
// a slow host fails here with a clear message instead of a transaction timing out mid-test.
const POLL_BUDGET_MS = 1_500;

async function poll(what: string, waiting: () => Promise<boolean>): Promise<void> {
  const deadline = performance.now() + POLL_BUDGET_MS;
  while (performance.now() < deadline) {
    if (await waiting()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`nothing waited on ${what}`);
}

/** Waits until a session of the test database waits for a lock on the table. */
function tableLockWaiter(db: () => PrismaClient, table: string): Promise<void> {
  return poll(table, async () => {
    const [row] = await db().$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_locks
      WHERE locktype = 'relation' AND NOT granted AND relation = to_regclass(${table})
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
    return (row?.waiting ?? 0) > 0;
  });
}

/**
 * Waits until a session of the test database waits for the advisory lock of the address: a bigint
 * key is held in `pg_locks` as its high 32 bits (`classid`) and low 32 bits (`objid`), `objsubid` 1.
 */
function addressLockWaiter(db: () => PrismaClient, email: string): Promise<void> {
  const key = `account_email:${normalizeEmail(email)}`;
  return poll(`the address lock of ${email}`, async () => {
    const [row] = await db().$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${key}, 0)`;
    return (row?.waiting ?? 0) > 0;
  });
}

/**
 * Holds `table` in SHARE mode, starts `first` and waits until it waits to write the table (its
 * transaction open, its account event number taken), starts `second` and waits until it waits on the
 * address lock of `email`, and only then lets the table go. Resolves to both results; everything
 * started is awaited before a failure is thrown.
 */
export async function overlapping<A, B>(
  db: () => PrismaClient,
  { table, email }: { readonly table: string; readonly email: string },
  first: () => Promise<A>,
  second: () => Promise<B>,
): Promise<[A, B]> {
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
    const a = first();
    started.push(a);
    await Promise.race([tableLockWaiter(db, table), finishedEarly(a, table)]);
    const b = second();
    started.push(b);
    await Promise.race([addressLockWaiter(db, email), finishedEarly(b, "the address lock")]);
    release();
    await held;
    return [await a, await b];
  } finally {
    release();
    await Promise.allSettled(started);
  }
}
