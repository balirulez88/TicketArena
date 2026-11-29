import { randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import type { AdmitRequest, QueueStore } from "./ports";
import { type ExecutionClock, queueKeys } from "./queue-scripts";

/** What the contract needs from an adapter's test file; test-only, not exported by the package. */
export interface QueueStoreContractHarness {
  /**
   * A store whose keys all start with `prefix` (already unique to the test file). Without an
   * `executionClock` its admission window runs on the backend's own clock (Redis `TIME`).
   */
  store(prefix: string, executionClock?: ExecutionClock): QueueStore;
  /** `count` stores that do not share a connection, for races; `close` releases them. */
  independentStores(
    prefix: string,
    count: number,
    executionClock?: ExecutionClock,
  ): Promise<{ readonly stores: readonly QueueStore[]; close(): void }>;
  /** Deletes one raw key, to build a state an older version of the scripts left behind. */
  deleteKey(key: string): Promise<void>;
  /** A raw ZSET's scores, oldest first, to read what the admit script logged. */
  scores(key: string): Promise<number[]>;
  /** A raw key's remaining time to live in ms (-1: none, -2: no key). */
  pttl(key: string): Promise<number>;
}

/**
 * The `QueueStore` contract (ADR 0010, AT-42): every adapter runs these tests against its real
 * backend, so the waiting room behaves the same on Upstash in production as on Redis locally.
 */
export function describeQueueStoreContract(
  adapter: string,
  filePrefix: string,
  harness: QueueStoreContractHarness,
): void {
  const queuedAt = (position: number) => ({ status: "QUEUED", position });
  const T0 = new Date("2027-05-01T10:00:00.000Z");
  const at = (ms: number) => new Date(T0.getTime() + ms);

  // Most tests run the admission window in controlled time: the stand-in for Redis's clock reads
  // each admit request's `now`, as for a caller whose command reaches Redis at once. The window's
  // logic is the same on either clock; the tests named "Redis execution time" use the real one.
  interface RequestClock extends ExecutionClock {
    set(at: Date): void;
  }
  const requestClock = (): RequestClock => {
    let executedAt = T0;
    return {
      now: () => executedAt,
      set(next) {
        executedAt = next;
      },
    };
  };
  // Sets the clock synchronously before delegating: the adapter reads it while building the
  // command, so concurrent admits on stores sharing one clock each see their own request's `now`.
  const followingRequests = (store: QueueStore, clock: RequestClock): QueueStore => ({
    ...store,
    admit(eventId, request) {
      clock.set(request.now);
      return store.admit(eventId, request);
    },
  });
  const storeWith = (namespace: string) => {
    const clock = requestClock();
    return followingRequests(harness.store(`${filePrefix}${namespace}`, clock), clock);
  };
  const onRedisTime = (namespace: string) => harness.store(`${filePrefix}${namespace}`);
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  describe(`QueueStore contract: ${adapter}`, () => {
    test("join returns the 1-based position and position reads it back", async () => {
      const store = storeWith("position:");
      const eventId = randomUUID();

      expect(await store.join(eventId, "a", { kind: "SEQUENCE" }, T0)).toEqual(queuedAt(1));
      expect(await store.join(eventId, "b", { kind: "SEQUENCE" }, T0)).toEqual(queuedAt(2));

      expect(await store.position(eventId, "b")).toBe(2);
      expect(await store.position(eventId, "nobody")).toBeNull();
    });

    test("pre-queue joins sort ahead of later joins by score; later joins are FIFO", async () => {
      const store = storeWith("order:");
      const eventId = randomUUID();

      await store.join(eventId, "early-high", { kind: "PRE_QUEUE", score: 0.9 }, T0);
      await store.join(eventId, "late-1", { kind: "SEQUENCE" }, T0);
      await store.join(eventId, "early-low", { kind: "PRE_QUEUE", score: 0.25 }, T0);
      await store.join(eventId, "late-2", { kind: "SEQUENCE" }, T0);

      expect(await store.position(eventId, "early-low")).toBe(1);
      expect(await store.position(eventId, "early-high")).toBe(2);
      expect(await store.position(eventId, "late-1")).toBe(3);
      expect(await store.position(eventId, "late-2")).toBe(4);
    });

    test("a second join keeps the first score (ZADD NX)", async () => {
      const store = storeWith("nx:");
      const eventId = randomUUID();
      await store.join(eventId, "a", { kind: "PRE_QUEUE", score: 0.9 }, T0);
      await store.join(eventId, "b", { kind: "PRE_QUEUE", score: 0.5 }, T0);

      expect(await store.join(eventId, "a", { kind: "PRE_QUEUE", score: 0.1 }, T0)).toEqual(
        queuedAt(2),
      );
      expect(await store.join(eventId, "a", { kind: "SEQUENCE" }, T0)).toEqual(queuedAt(2));
    });

    test("leave removes the member and reports whether it was queued", async () => {
      const store = storeWith("leave:");
      const eventId = randomUUID();
      await store.join(eventId, "a", { kind: "SEQUENCE" }, T0);
      await store.join(eventId, "b", { kind: "SEQUENCE" }, T0);

      expect(await store.leave(eventId, "a")).toBe(true);
      expect(await store.leave(eventId, "a")).toBe(false);
      expect(await store.position(eventId, "a")).toBeNull();
      expect(await store.position(eventId, "b")).toBe(1);
    });

    test("stores with different prefixes do not share a queue", async () => {
      const eventId = randomUUID();
      await storeWith("one:").join(eventId, "a", { kind: "SEQUENCE" }, T0);

      expect(await storeWith("two:").position(eventId, "a")).toBeNull();
      expect(await storeWith("two:").join(eventId, "b", { kind: "SEQUENCE" }, T0)).toEqual(
        queuedAt(1),
      );
    });

    test("concurrent joins on separate connections get distinct consecutive positions", async () => {
      const eventId = randomUUID();
      const { stores, close } = await harness.independentStores(`${filePrefix}race:`, 8);
      try {
        const positions = await Promise.all(
          Array.from({ length: 40 }, async (_, index) => {
            const store = stores[index % stores.length] ?? storeWith("race:");
            const joined = await store.join(eventId, `buyer-${index}`, { kind: "SEQUENCE" }, T0);
            return joined.status === "QUEUED" ? joined.position : 0;
          }),
        );

        expect([...positions].sort((a, b) => a - b)).toEqual(
          Array.from({ length: 40 }, (_, index) => index + 1),
        );
      } finally {
        close();
      }
    });
  });

  describe(`QueueStore contract (admission and slots): ${adapter}`, () => {
    const TTL = 30 * 60_000;
    const request = (
      now: Date,
      admitRate: number,
      maxActive: number,
      count = admitRate,
    ): AdmitRequest => ({
      now,
      admitRate,
      maxActive,
      admissionTtlMs: TTL,
      jtis: Array.from({ length: count }, () => randomUUID()),
    });

    /** One reap call with a batch large enough for every test that is not about batching. */
    const reapOnce = (store: QueueStore, eventId: string, now: Date, idleBefore: Date) =>
      store.reap(eventId, { now, idleBefore, batchSize: 100 });

    async function queueOf(store: QueueStore, eventId: string, count: number) {
      for (let index = 1; index <= count; index += 1) {
        await store.join(eventId, `m${index}`, { kind: "SEQUENCE" }, T0);
      }
    }

    test("admit moves the queue head into the active set, in queue order, with one jti each", async () => {
      const store = storeWith("admit:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 3);

      const admitted = await store.admit(eventId, request(T0, 2, 10));

      expect(admitted.map((admission) => admission.sessionId)).toEqual(["m1", "m2"]);
      expect(new Set(admitted.map((admission) => admission.jti)).size).toBe(2);
      expect(await store.position(eventId, "m1")).toBeNull();
      expect(await store.position(eventId, "m3")).toBe(1);
      expect(await store.counts(eventId)).toEqual({ queued: 1, active: 2 });
      for (const admission of admitted) {
        expect(await store.isAdmitted(eventId, admission.jti, T0)).toBe(true);
      }
    });

    test("admit never admits more than admitRate in any one-second window of execution time", async () => {
      const store = storeWith("window:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 20);

      expect(await store.admit(eventId, request(T0, 4, 100))).toHaveLength(4);
      expect(await store.admit(eventId, request(T0, 4, 100))).toHaveLength(0);
      expect(await store.admit(eventId, request(at(500), 4, 100))).toHaveLength(0);
      // A tick 999 ms after a full one shares its second, the gap that gave 19 in ticket 39.
      expect(await store.admit(eventId, request(at(999), 4, 100))).toHaveLength(0);
      expect(await store.admit(eventId, request(at(1_000), 4, 100))).toHaveLength(4);
      // A long pause allows one second's worth, no more.
      expect(await store.admit(eventId, request(at(60_000), 4, 100))).toHaveLength(4);
    });

    test("a tick less than a second after a partial one admits only what the window has left", async () => {
      const store = storeWith("window-partial:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 1);

      expect(await store.admit(eventId, request(T0, 4, 100))).toHaveLength(1);
      for (let index = 2; index <= 20; index += 1) {
        await store.join(eventId, `m${index}`, { kind: "SEQUENCE" }, T0);
      }
      expect(await store.admit(eventId, request(at(400), 4, 100))).toHaveLength(3);
      expect(await store.admit(eventId, request(at(999), 4, 100))).toHaveLength(0);
      // T0's admission has left the window; the three of 400 ms are still in it.
      expect(await store.admit(eventId, request(at(1_000), 4, 100))).toHaveLength(1);
      expect(await store.admit(eventId, request(at(1_400), 4, 100))).toHaveLength(3);
    });

    test("an execution clock that steps back admits nothing while the window still holds admitRate", async () => {
      const store = storeWith("window-back:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 20);

      expect(await store.admit(eventId, request(at(1_000), 4, 100))).toHaveLength(4);
      expect(await store.admit(eventId, request(T0, 4, 100))).toHaveLength(0);
      expect(await store.admit(eventId, request(at(1_999), 4, 100))).toHaveLength(0);
      expect(await store.admit(eventId, request(at(2_000), 4, 100))).toHaveLength(4);
    });

    test("on Redis execution time, ticks whose callers sampled a second or a minute apart but ran within one second admit admitRate between them", async () => {
      const store = onRedisTime("window-execution:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 20);

      // PR #24 review: two tickers sample their clocks 1,000 ms apart, but Redis runs both
      // commands within the same second. Stamped with the callers' clocks, each would be granted
      // a full admitRate. On Redis's clock the second and third find the window full.
      const started = Date.now();
      expect(await store.admit(eventId, request(T0, 4, 100))).toHaveLength(4);
      expect(await store.admit(eventId, request(at(1_000), 4, 100))).toHaveLength(0);
      expect(await store.admit(eventId, request(at(60_000), 4, 100))).toHaveLength(0);
      expect(Date.now() - started).toBeLessThan(900);

      // Redis time, not the callers', opens the window again: a caller clock back at T0 admits.
      await pause(1_100);
      expect(await store.admit(eventId, request(T0, 4, 100))).toHaveLength(4);
    });

    test("on Redis execution time, the admission log is stamped when Redis ran the admit and expires one admission TTL after the last one", async () => {
      const store = onRedisTime("log-execution:");
      const eventId = randomUUID();
      const log = queueKeys(`${filePrefix}log-execution:`, eventId).admissionLog;
      await queueOf(store, eventId, 3);

      const before = Date.now();
      await store.admit(eventId, request(T0, 2, 100));
      const after = Date.now();

      // The caller said 2027; the log says when Redis granted them (within a host clock skew).
      const stamps = await harness.scores(log);
      expect(stamps).toHaveLength(2);
      for (const stamp of stamps) {
        expect(stamp).toBeGreaterThan(before - 2_000);
        expect(stamp).toBeLessThan(after + 2_000);
      }
      const ttl = await harness.pttl(log);
      expect(ttl).toBeGreaterThan(TTL - 60_000);
      expect(ttl).toBeLessThanOrEqual(TTL);
    });

    test("the admission log drops admissions older than the admission TTL, and a tick that admits nothing leaves its expiry alone", async () => {
      const store = storeWith("log-trim:");
      const eventId = randomUUID();
      const log = queueKeys(`${filePrefix}log-trim:`, eventId).admissionLog;
      await queueOf(store, eventId, 3);

      await store.admit(eventId, request(T0, 1, 100));
      await store.admit(eventId, request(at(TTL + 1), 1, 100));
      expect(await harness.scores(log)).toEqual([at(TTL + 1).getTime()]);

      await harness.deleteKey(queueKeys(`${filePrefix}log-trim:`, eventId).queue);
      const expiry = await harness.pttl(log);
      expect(await store.admit(eventId, request(at(TTL + 2_000), 1, 100))).toHaveLength(0);
      expect(await harness.pttl(log)).toBeLessThanOrEqual(expiry);
    });

    test("admit never fills more than maxActive slots", async () => {
      const store = storeWith("cap:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 10);

      expect(await store.admit(eventId, request(T0, 5, 3))).toHaveLength(3);
      expect(await store.admit(eventId, request(at(5_000), 5, 3))).toHaveLength(0);
      await store.releaseSlot(eventId, "m1");
      expect(await store.admit(eventId, request(at(10_000), 5, 3))).toEqual([
        expect.objectContaining({ sessionId: "m4" }),
      ]);
      expect(await store.counts(eventId)).toEqual({ queued: 6, active: 3 });
    });

    test("an empty queue spends no tokens", async () => {
      const store = storeWith("empty:");
      const eventId = randomUUID();

      expect(await store.admit(eventId, request(T0, 3, 10))).toEqual([]);
      await queueOf(store, eventId, 5);
      expect(await store.admit(eventId, request(T0, 3, 10))).toHaveLength(3);
    });

    test("heartbeat refreshes only members that hold a slot", async () => {
      const store = storeWith("heartbeat:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 2);
      await store.admit(eventId, request(T0, 1, 10));

      expect(await store.heartbeat(eventId, "m1", at(60_000))).toBe(true);
      expect(await store.heartbeat(eventId, "m2", at(60_000))).toBe(false);
      expect(await store.heartbeat(eventId, "nobody", at(60_000))).toBe(false);
      expect(await store.counts(eventId)).toEqual({ queued: 1, active: 1 });
      // The heartbeat at 60s keeps m1 out of a reap that frees anything idle since 30s.
      expect(await reapOnce(store, eventId, at(120_000), at(30_000))).toEqual({
        freed: [],
        more: false,
      });
    });

    test("a heartbeat does not keep a slot whose admission expired", async () => {
      const store = storeWith("heartbeat-expired:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 1);
      await store.admit(eventId, request(T0, 1, 10));

      expect(await store.heartbeat(eventId, "m1", at(TTL - 1))).toBe(true);
      expect(await store.heartbeat(eventId, "m1", at(TTL))).toBe(false);
      expect(await store.heartbeat(eventId, "m1", at(TTL + 60_000))).toBe(false);
      // lastSeenAt stayed at TTL - 1, so the slot is idle once the cutoff passes it.
      expect(await reapOnce(store, eventId, at(TTL + 90_000), at(TTL))).toEqual({
        freed: ["m1"],
        more: false,
      });
    });

    test("a slot admitted before the holders index existed is freed once idle, however often it polls", async () => {
      const namespace = "legacy-layout:";
      const store = storeWith(namespace);
      const eventId = randomUUID();
      await queueOf(store, eventId, 1);
      await store.admit(eventId, request(T0, 1, 10));
      // The layout before ticket 69: the same slot, admission and jti, but no reverse index.
      await harness.deleteKey(`${filePrefix}${namespace}waiting-room:{${eventId}}:holders`);
      expect(await store.heartbeat(eventId, "m1", at(TTL - 1))).toBe(true);

      // The reaper finds the expired jti but no holder: it drops the jti and frees nothing.
      expect(await reapOnce(store, eventId, at(TTL + 1_000), at(TTL - 89_000))).toEqual({
        freed: [],
        more: false,
      });
      // The buyer keeps polling; with no valid admission the polls no longer refresh the slot.
      for (let poll = 1; poll <= 30; poll += 1) {
        expect(await store.heartbeat(eventId, "m1", at(TTL + poll * 3_000))).toBe(false);
      }

      expect(await reapOnce(store, eventId, at(TTL + 90_000), at(TTL))).toEqual({
        freed: ["m1"],
        more: false,
      });
      expect(await store.counts(eventId)).toEqual({ queued: 0, active: 0 });
    });

    test("releaseSlot frees the slot and revokes the admission jti", async () => {
      const store = storeWith("release:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 1);
      const [admission] = await store.admit(eventId, request(T0, 1, 10));

      expect(await store.releaseSlot(eventId, "m1")).toBe(true);
      expect(await store.releaseSlot(eventId, "m1")).toBe(false);
      expect(await store.isAdmitted(eventId, admission?.jti ?? "", T0)).toBe(false);
      expect(await store.heartbeat(eventId, "m1", T0)).toBe(false);
      expect(await store.counts(eventId)).toEqual({ queued: 0, active: 0 });
    });

    test("leave also frees the member's slot and revokes its jti", async () => {
      const store = storeWith("leave-slot:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 2);
      const [admission] = await store.admit(eventId, request(T0, 1, 10));

      expect(await store.leave(eventId, "m1")).toBe(true);
      expect(await store.leave(eventId, "m1")).toBe(false);
      expect(await store.isAdmitted(eventId, admission?.jti ?? "", T0)).toBe(false);
      expect(await store.heartbeat(eventId, "m1", T0)).toBe(false);
      expect(await store.counts(eventId)).toEqual({ queued: 1, active: 0 });
      expect(await store.leave(eventId, "m2")).toBe(true);
    });

    test("a leave racing a ticker on another connection never leaves the member admitted", async () => {
      // Leaving is one script: whichever runs first, the member ends with no queue entry, no
      // slot and no valid jti. Two separate commands would let the ticker admit in between.
      const { stores, close } = await harness.independentStores(`${filePrefix}leave-race:`, 2);
      const [leaver, ticker] = stores;
      if (leaver === undefined || ticker === undefined) {
        throw new Error("independentStores returned fewer than two stores");
      }
      try {
        for (let round = 0; round < 25; round += 1) {
          const eventId = randomUUID();
          await leaver.join(eventId, "m", { kind: "SEQUENCE" }, T0);

          const [, admitted] = await Promise.all([
            leaver.leave(eventId, "m"),
            ticker.admit(eventId, request(T0, 1, 10)),
          ]);

          expect(await leaver.counts(eventId)).toEqual({ queued: 0, active: 0 });
          for (const admission of admitted) {
            expect(await leaver.isAdmitted(eventId, admission.jti, T0)).toBe(false);
          }
        }
      } finally {
        close();
      }
    });

    test("join by a member that holds a slot answers ADMITTED and keeps its jti and its one slot", async () => {
      const store = storeWith("rejoin-admitted:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 2);
      const [admission] = await store.admit(eventId, request(T0, 1, 10));
      const jti = admission?.jti ?? "";

      expect(await store.join(eventId, "m1", { kind: "SEQUENCE" }, T0)).toEqual({
        status: "ADMITTED",
      });
      expect(await store.join(eventId, "m1", { kind: "PRE_QUEUE", score: 0.1 }, T0)).toEqual({
        status: "ADMITTED",
      });

      expect(await store.position(eventId, "m1")).toBeNull();
      expect(await store.counts(eventId)).toEqual({ queued: 1, active: 1 });
      // More ticks admit m2 and then find an empty queue: m1 is never re-admitted with a new jti.
      const later = [
        ...(await store.admit(eventId, request(at(1_000), 1, 10))),
        ...(await store.admit(eventId, request(at(2_000), 1, 10))),
      ];
      expect(later.map((next) => next.sessionId)).toEqual(["m2"]);
      expect(await store.isAdmitted(eventId, jti, at(2_000))).toBe(true);
      expect(await store.counts(eventId)).toEqual({ queued: 0, active: 2 });
      expect(await store.releaseSlot(eventId, "m1")).toBe(true);
      expect(await store.releaseSlot(eventId, "m1")).toBe(false);
    });

    test("a member whose slot was freed (leave, release, reap) joins again at the back", async () => {
      const store = storeWith("rejoin-freed:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 4);
      await store.admit(eventId, request(T0, 3, 10));
      await store.leave(eventId, "m1");
      await store.releaseSlot(eventId, "m2");
      await store.heartbeat(eventId, "m3", at(TTL));
      expect(await reapOnce(store, eventId, at(TTL), at(TTL - 5_000))).toEqual({
        freed: ["m3"],
        more: false,
      });

      expect(await store.join(eventId, "m2", { kind: "SEQUENCE" }, T0)).toEqual(queuedAt(2));
      expect(await store.join(eventId, "m1", { kind: "SEQUENCE" }, T0)).toEqual(queuedAt(3));
      expect(await store.join(eventId, "m3", { kind: "SEQUENCE" }, T0)).toEqual(queuedAt(4));
      expect(await store.counts(eventId)).toEqual({ queued: 4, active: 0 });
    });

    test("a join racing a ticker on another connection never queues an admitted member again", async () => {
      // The slot check and the queue write are one script: whichever runs first, the member ends
      // admitted once and not queued. Separate commands would let the ticker admit in between.
      const { stores, close } = await harness.independentStores(`${filePrefix}join-race:`, 2);
      const [joiner, ticker] = stores;
      if (joiner === undefined || ticker === undefined) {
        throw new Error("independentStores returned fewer than two stores");
      }
      try {
        for (let round = 0; round < 25; round += 1) {
          const eventId = randomUUID();
          await joiner.join(eventId, "m", { kind: "SEQUENCE" }, T0);

          const [, admitted] = await Promise.all([
            joiner.join(eventId, "m", { kind: "SEQUENCE" }, T0),
            ticker.admit(eventId, request(T0, 1, 10)),
          ]);

          expect(admitted).toHaveLength(1);
          expect(await joiner.counts(eventId)).toEqual({ queued: 0, active: 1 });
          expect(await joiner.join(eventId, "m", { kind: "SEQUENCE" }, T0)).toEqual({
            status: "ADMITTED",
          });
        }
      } finally {
        close();
      }
    });

    test("join by a member whose admission expired frees its slot, revokes its jti and queues it at the back", async () => {
      const store = storeWith("rejoin-expired:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 2);
      const [admission] = await store.admit(eventId, request(T0, 1, 10));
      // The reaper has not run: m1 still holds its slot, but its admission expired at TTL.
      expect(await store.join(eventId, "m1", { kind: "SEQUENCE" }, at(TTL))).toEqual(queuedAt(2));

      expect(await store.isAdmitted(eventId, admission?.jti ?? "", at(TTL - 1))).toBe(false);
      expect(await store.admission(eventId, "m1", at(TTL - 1))).toBeNull();
      expect(await store.counts(eventId)).toEqual({ queued: 2, active: 0 });
    });

    test("join leaves a slot alone until the instant its admission expires", async () => {
      const store = storeWith("rejoin-boundary:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 1);
      const [admission] = await store.admit(eventId, request(T0, 1, 10));

      expect(await store.join(eventId, "m1", { kind: "SEQUENCE" }, at(TTL - 1))).toEqual({
        status: "ADMITTED",
      });
      expect(await store.isAdmitted(eventId, admission?.jti ?? "", at(TTL - 1))).toBe(true);
    });

    test("a delayed join after an expired slot was replaced keeps the fresh admission", async () => {
      // The interleaving from the PR #12 review: join A clears the expired slot and queues m, the
      // ticker admits m with a fresh jti, then join B (sent at the same time as A) arrives. B must
      // see the fresh admission and leave it alone, because the check and the removal are one step.
      const store = storeWith("rejoin-delayed:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 1);
      await store.admit(eventId, request(T0, 1, 10));

      expect(await store.join(eventId, "m1", { kind: "SEQUENCE" }, at(TTL))).toEqual(queuedAt(1));
      const [fresh] = await store.admit(eventId, request(at(TTL), 1, 10));
      expect(await store.join(eventId, "m1", { kind: "SEQUENCE" }, at(TTL))).toEqual({
        status: "ADMITTED",
      });

      expect(await store.isAdmitted(eventId, fresh?.jti ?? "", at(TTL))).toBe(true);
      expect(await store.counts(eventId)).toEqual({ queued: 0, active: 1 });
    });

    test("concurrent rejoins of an expired slot racing a ticker never revoke a fresh admission", async () => {
      // Two rejoins (a refresh and a second tab) and a tick run on separate connections after m's
      // admission expired. Whatever the order, m ends either queued or holding the jti the ticker
      // granted, never both and never with that jti revoked; a later delayed join changes nothing.
      const { stores, close } = await harness.independentStores(`${filePrefix}rejoin-race:`, 3);
      const [first, second, ticker] = stores;
      if (first === undefined || second === undefined || ticker === undefined) {
        throw new Error("independentStores returned fewer than three stores");
      }
      const rejoinRound = async () => {
        const eventId = randomUUID();
        await first.join(eventId, "m", { kind: "SEQUENCE" }, T0);
        await ticker.admit(eventId, request(T0, 1, 10));

        const [, , admitted] = await Promise.all([
          first.join(eventId, "m", { kind: "SEQUENCE" }, at(TTL)),
          second.join(eventId, "m", { kind: "SEQUENCE" }, at(TTL)),
          ticker.admit(eventId, request(at(TTL), 1, 10)),
        ]);
        const delayed = await second.join(eventId, "m", { kind: "SEQUENCE" }, at(TTL));

        const counts = await first.counts(eventId);
        expect(counts.queued + counts.active).toBe(1);
        for (const admission of admitted) {
          expect(await first.isAdmitted(eventId, admission.jti, at(TTL))).toBe(true);
        }
        expect(delayed).toEqual(admitted.length === 1 ? { status: "ADMITTED" } : queuedAt(1));
      };
      try {
        for (let round = 0; round < 25; round += 1) {
          await rejoinRound();
        }
      } finally {
        close();
      }
    });

    test("reap frees idle slots and slots whose admission expired, revoking their jtis", async () => {
      const store = storeWith("reap:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 3);
      const first = await store.admit(eventId, request(T0, 1, 10));
      const later = await store.admit(eventId, request(at(TTL - 10_000), 2, 10));
      // m1 keeps heartbeating but its admission expires at TTL; m3 stays fresh; m2 goes idle.
      await store.heartbeat(eventId, "m1", at(TTL));
      await store.heartbeat(eventId, "m3", at(TTL));

      const { freed, more } = await reapOnce(store, eventId, at(TTL), at(TTL - 5_000));

      expect([...freed].sort()).toEqual(["m1", "m2"]);
      expect(more).toBe(false);
      const jtiOf = (member: string) =>
        [...first, ...later].find((admission) => admission.sessionId === member)?.jti ?? "";
      expect(await store.isAdmitted(eventId, jtiOf("m1"), at(TTL - 1))).toBe(false);
      expect(await store.isAdmitted(eventId, jtiOf("m2"), at(TTL))).toBe(false);
      expect(await store.isAdmitted(eventId, jtiOf("m3"), at(TTL))).toBe(true);
      expect(await store.counts(eventId)).toEqual({ queued: 0, active: 1 });
    });

    test("one reap call frees at most the batch size; repeated calls free every idle or expired slot and nothing else", async () => {
      const store = storeWith("reap-batch:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 9);
      const early = await store.admit(eventId, request(T0, 5, 20));
      const late = await store.admit(eventId, request(at(TTL - 10_000), 4, 20));
      // m1-m3 poll but their admissions expire at TTL; m4, m5 are idle and expired; m6, m7 are
      // idle with a valid admission; m8, m9 poll with a valid admission and must survive.
      for (const member of ["m1", "m2", "m3", "m8", "m9"]) {
        await store.heartbeat(eventId, member, at(TTL));
      }
      const cutoffs = { now: at(TTL), idleBefore: at(TTL - 5_000), batchSize: 2 };

      const first = await store.reap(eventId, cutoffs);
      expect(first.freed).toHaveLength(2);
      expect(first.more).toBe(true);
      expect(await store.counts(eventId)).toEqual({ queued: 0, active: 7 });

      const freed = [...first.freed];
      let more = first.more;
      for (let call = 0; more && call < 10; call += 1) {
        const next = await store.reap(eventId, cutoffs);
        expect(next.freed.length).toBeLessThanOrEqual(2);
        freed.push(...next.freed);
        more = next.more;
      }

      expect(more).toBe(false);
      expect(freed.sort()).toEqual(["m1", "m2", "m3", "m4", "m5", "m6", "m7"]);
      expect(await store.reap(eventId, cutoffs)).toEqual({ freed: [], more: false });
      expect(await store.counts(eventId)).toEqual({ queued: 0, active: 2 });
      for (const admission of [...early, ...late]) {
        const kept = admission.sessionId === "m8" || admission.sessionId === "m9";
        expect(await store.isAdmitted(eventId, admission.jti, at(TTL - 1))).toBe(kept);
      }
    });

    test("clearEvent drops the event's queue, slots, admissions and admission log, and no other event's", async () => {
      const store = storeWith("clear:");
      const eventId = randomUUID();
      const otherId = randomUUID();
      await queueOf(store, eventId, 3);
      await queueOf(store, otherId, 2);
      const [admission] = await store.admit(eventId, request(T0, 1, 10));
      await store.admit(otherId, request(T0, 1, 10));

      await store.clearEvent(eventId);

      expect(await store.counts(eventId)).toEqual({ queued: 0, active: 0 });
      expect(await store.isAdmitted(eventId, admission?.jti ?? "", T0)).toBe(false);
      // The window is empty again and the sequence restarts, as for a never-seen event.
      await queueOf(store, eventId, 3);
      expect(await store.position(eventId, "m1")).toBe(1);
      expect(await store.admit(eventId, request(T0, 2, 10))).toHaveLength(2);
      expect(await store.counts(otherId)).toEqual({ queued: 1, active: 1 });
    });

    test("an admission is valid until its expiry", async () => {
      const store = storeWith("expiry:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 1);
      const [admission] = await store.admit(eventId, request(T0, 1, 10));
      const jti = admission?.jti ?? "";

      expect(await store.isAdmitted(eventId, jti, at(TTL - 1))).toBe(true);
      expect(await store.isAdmitted(eventId, jti, at(TTL))).toBe(false);
      expect(await store.isAdmitted(eventId, "unknown", T0)).toBe(false);
    });

    test("admission reads back the member's jti and expiry; null without a slot", async () => {
      const store = storeWith("admission:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 2);
      const [admission] = await store.admit(eventId, request(T0, 1, 10));

      expect(await store.admission(eventId, "m1", T0)).toEqual({
        jti: admission?.jti,
        expiresAt: at(TTL),
      });
      expect(await store.admission(eventId, "m2", T0)).toBeNull();
      expect(await store.admission(eventId, "nobody", T0)).toBeNull();
      await store.releaseSlot(eventId, "m1");
      expect(await store.admission(eventId, "m1", T0)).toBeNull();
    });

    test("admitImmediately gives the member a slot and a jti valid for the ttl, bypassing the queue", async () => {
      const store = storeWith("admit-now:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 2);
      const jti = randomUUID();

      expect(
        await store.admitImmediately(eventId, "m2", { now: T0, admissionTtlMs: TTL, jti }),
      ).toBe(true);

      expect(await store.admission(eventId, "m2", T0)).toEqual({ jti, expiresAt: at(TTL) });
      expect(await store.isAdmitted(eventId, jti, at(TTL - 1))).toBe(true);
      expect(await store.position(eventId, "m2")).toBeNull();
      expect(await store.counts(eventId)).toEqual({ queued: 1, active: 1 });
      expect(await store.heartbeat(eventId, "m2", T0)).toBe(true);
    });

    test("admitImmediately keeps a member's existing slot and jti", async () => {
      const store = storeWith("admit-now-again:");
      const eventId = randomUUID();
      const first = randomUUID();
      await store.admitImmediately(eventId, "m1", { now: T0, admissionTtlMs: TTL, jti: first });

      expect(
        await store.admitImmediately(eventId, "m1", {
          now: at(60_000),
          admissionTtlMs: TTL,
          jti: randomUUID(),
        }),
      ).toBe(false);

      expect(await store.admission(eventId, "m1", T0)).toEqual({ jti: first, expiresAt: at(TTL) });
      expect(await store.counts(eventId)).toEqual({ queued: 0, active: 1 });
    });

    test("admission is null once its jti expired, before any reap", async () => {
      const store = storeWith("admission-expiry:");
      const eventId = randomUUID();
      await queueOf(store, eventId, 1);
      const [admission] = await store.admit(eventId, request(T0, 1, 10));

      expect(await store.admission(eventId, "m1", at(TTL - 1))).toEqual({
        jti: admission?.jti,
        expiresAt: at(TTL),
      });
      expect(await store.admission(eventId, "m1", at(TTL))).toBeNull();
    });

    test("admitImmediately replaces a slot whose admission expired with a fresh jti", async () => {
      const store = storeWith("admit-now-expired:");
      const eventId = randomUUID();
      const first = randomUUID();
      const second = randomUUID();
      await store.admitImmediately(eventId, "m1", { now: T0, admissionTtlMs: TTL, jti: first });

      expect(
        await store.admitImmediately(eventId, "m1", {
          now: at(TTL),
          admissionTtlMs: TTL,
          jti: second,
        }),
      ).toBe(true);

      expect(await store.admission(eventId, "m1", at(TTL))).toEqual({
        jti: second,
        expiresAt: at(2 * TTL),
      });
      expect(await store.isAdmitted(eventId, first, T0)).toBe(false);
      expect(await store.counts(eventId)).toEqual({ queued: 0, active: 1 });
    });

    test("AT-38: concurrent admit ticks on separate connections never exceed admitRate per second or maxActive", async () => {
      const eventId = randomUUID();
      await queueOf(storeWith("admit-race:"), eventId, 50);
      const clock = requestClock();
      const independent = await harness.independentStores(`${filePrefix}admit-race:`, 8, clock);
      const stores = independent.stores.map((store) => followingRequests(store, clock));
      const close = () => independent.close();
      try {
        const burst = await Promise.all(
          stores.map((store) => store.admit(eventId, request(T0, 5, 7))),
        );
        const refill = await Promise.all(
          stores.map((store) => store.admit(eventId, request(at(1_000), 5, 7))),
        );

        const first = burst.flat().map((admission) => admission.sessionId);
        const second = refill.flat().map((admission) => admission.sessionId);
        expect(first).toHaveLength(5);
        expect(second).toHaveLength(2);
        expect(new Set([...first, ...second]).size).toBe(7);
        expect(await storeWith("admit-race:").counts(eventId)).toEqual({ queued: 43, active: 7 });
      } finally {
        close();
      }
    });
  });
}
