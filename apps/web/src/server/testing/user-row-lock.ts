import type { PrismaClient } from "@ticketarena/db";

// Test-only: queue requests on one user's row lock in a known order, so a test can make
// transactions of one user overlap exactly where a race would. Real Postgres; nothing is faked.

/**
 * Holds a FOR UPDATE lock on the user's row until `release`. `taken` settles once the lock is held
 * and rejects if the holding transaction fails first; `held` settles when the transaction ends.
 */
function lockUserRow(
  db: () => PrismaClient,
  userId: string,
): {
  taken: Promise<void>;
  release: () => void;
  held: Promise<void>;
} {
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let lockTaken = (): void => undefined;
  const signalled = new Promise<void>((resolve) => {
    lockTaken = resolve;
  });
  const held = db().$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "identity"."users" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      lockTaken();
      await released;
    },
    { timeout: 60_000 },
  );
  const endedFirst = held.then(() => {
    throw new Error("the user row lock ended before it was taken");
  });
  return { taken: Promise.race([signalled, endedFirst]), release, held };
}

/** Starts a request and returns it once it waits on the locked user row. */
export type Enqueue = <T>(request: Promise<T>) => Promise<() => Promise<T>>;

/** Settles only if the request finishes, which a request queued on a held lock must not do. */
function finishedEarly(request: Promise<unknown>): Promise<never> {
  return request.then(
    () => {
      throw new Error("the request finished before it waited on the user row");
    },
    (error: unknown) => {
      throw new Error("the request failed before it waited on the user row", { cause: error });
    },
  );
}

/**
 * Locks the user's row, lets `queue` start requests that line up on it in order, runs
 * `beforeRelease`, then lets the row go. Every started request is watched from the moment it
 * starts, and the lock's transaction and all started requests are awaited together after the
 * release, so a failure in cleanup never hides the failure that ended the queue.
 */
export async function whileUserRowLocked<R>(
  db: () => PrismaClient,
  userId: string,
  queue: (enqueue: Enqueue) => Promise<R>,
  beforeRelease: () => void = () => undefined,
): Promise<R> {
  const lock = lockUserRow(db, userId);
  await lock.taken;
  const started: Promise<unknown>[] = [];
  const enqueue: Enqueue = async (request) => {
    started.push(request);
    await Promise.race([waitForLockWaiters(db, started.length), finishedEarly(request)]);
    return () => request;
  };
  let queued: R;
  try {
    queued = await queue(enqueue);
    beforeRelease();
  } catch (error) {
    lock.release();
    await Promise.allSettled([lock.held, ...started]);
    throw error;
  }
  lock.release();
  const [held] = await Promise.allSettled([lock.held, ...started]);
  if (held?.status === "rejected") {
    throw held.reason;
  }
  return queued;
}

/** Waits until this many sessions of the test database wait on a lock. */
async function waitForLockWaiters(db: () => PrismaClient, count: number): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    const [row] = await db().$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if ((row?.waiting ?? 0) >= count) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`fewer than ${count} requests waited on a lock`);
}
