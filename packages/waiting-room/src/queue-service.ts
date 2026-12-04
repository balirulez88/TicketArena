import type {
  Admission,
  AdmissionLimits,
  AdmissionPolicy,
  Clock,
  EventSchedule,
  JoinScore,
  QueueCounts,
  QueueStore,
  Random,
  ReapBudget,
  SlotAdmission,
} from "./ports";

/** A slot not seen (no status poll, no admitted call) for longer than this is reaped (spec). */
export const SLOT_IDLE_TIMEOUT_MS = 90_000;

/** An admission is valid this long from `admittedAt`, fixed, never renewed (ADR 0008). */
export const ADMISSION_TTL_MS = 30 * 60_000;

/**
 * One reap call examines at most 100 candidates, so the atomic script never blocks the event's
 * other queue operations for long; a pass makes up to 50 calls (5,000 slots per event every 15 s)
 * and leaves the rest to the next pass.
 */
export const REAP_BUDGET: ReapBudget = { batchSize: 100, maxBatches: 50 };

export interface QueuedView {
  readonly status: "QUEUED";
  /** 1-based: position 1 is the head of the queue. */
  readonly position: number;
  /** `ceil(position / admitRatePerSecond)`. */
  readonly etaSeconds: number;
}

/**
 * `NOT_OPEN` before the queue opens (nothing queued, no one admitted); `ADMISSIBLE` once the queue
 * has closed: the session is admitted at once, outside the queue (spec: "join admits
 * immediately"), and keeps an admission it already holds. `ADMITTED` while the queue is open: the
 * session already holds a slot and keeps it and its admission.
 */
export type JoinResult =
  | QueuedView
  | { readonly status: "NOT_OPEN"; readonly queueOpensAt: Date }
  | { readonly status: "ADMISSIBLE" }
  | { readonly status: "ADMITTED" };

/**
 * `ADMITTED`: the session holds one of the event's active slots, with that slot's admission (the
 * web app signs it into the admission token).
 */
export type StatusResult =
  | QueuedView
  | { readonly status: "ADMITTED"; readonly admission: SlotAdmission }
  | { readonly status: "NOT_QUEUED" };

export interface QueueService {
  join(event: EventSchedule, sessionId: string): Promise<JoinResult>;
  /** Also heartbeats the session's slot when it holds one. */
  status(eventId: string, sessionId: string): Promise<StatusResult>;
  /** Leaves the queue and frees the session's slot, revoking its admission. */
  leave(eventId: string, sessionId: string): Promise<{ readonly left: boolean }>;
  /** Refreshes the slot's `lastSeenAt`; `true` when the session holds a validly admitted slot. */
  heartbeat(eventId: string, sessionId: string): Promise<boolean>;
  /**
   * One admission tick (the worker runs it every second): admits while the limits allow, and no
   * one before the event's `onSaleAt`.
   */
  admitTick(event: EventSchedule, limits: AdmissionLimits): Promise<readonly Admission[]>;
  /**
   * One reaper pass: frees slots idle for over 90 s or with an expired admission, in bounded
   * store calls until none remain or the reap budget is spent; returns the freed sessions.
   */
  reap(eventId: string): Promise<readonly string[]>;
  /** Frees the session's slot and revokes its admission (order placed); `true` when it held one. */
  releaseSlot(eventId: string, sessionId: string): Promise<boolean>;
  /** Whether the admission `jti` is valid now: in the admitted set and not expired. */
  isAdmitted(eventId: string, jti: string): Promise<boolean>;
  /** Queue length and active-shopper count, for the dashboard. */
  counts(eventId: string): Promise<QueueCounts>;
}

export interface QueueServiceDeps {
  readonly store: QueueStore;
  readonly policy: AdmissionPolicy;
  readonly clock: Clock;
  readonly random: Random;
  /** Admission ids (`jti`); injected like the clock so ids are not drawn inside the module. */
  readonly newId: () => string;
  /** Expected admissions per second; used only for the ETA. */
  readonly admitRatePerSecond: number;
  /** Bounds one reaper pass; defaults to `REAP_BUDGET`. */
  readonly reapBudget?: ReapBudget;
}

export function createQueueService(deps: QueueServiceDeps): QueueService {
  const queued = (position: number): QueuedView => ({
    status: "QUEUED",
    position,
    etaSeconds: Math.ceil(position / deps.admitRatePerSecond),
  });

  return {
    async join(event, sessionId) {
      const now = deps.clock.now();
      const phase = deps.policy.phase(event, now);
      // Admitting before the queue opens would hand an early arrival an admission still valid at
      // onSaleAt, skipping the randomized pre-queue (ADR 0008); so it only says when to come back.
      if (phase === "NOT_OPEN") {
        return { status: "NOT_OPEN", queueOpensAt: event.queueOpensAt };
      }
      if (phase === "CLOSED") {
        // holdSeats always requires an admission (ADR 0008), so a closed queue admits at once
        // rather than letting buyers through without one.
        await deps.store.admitImmediately(event.id, sessionId, {
          now,
          admissionTtlMs: ADMISSION_TTL_MS,
          jti: deps.newId(),
        });
        return { status: "ADMISSIBLE" };
      }
      // A random score below every later score is equivalent to shuffling the whole pre-queue at
      // onSaleAt (ADR 0008), so arriving early or refreshing gains nothing.
      const score: JoinScore =
        now.getTime() < event.onSaleAt.getTime()
          ? { kind: "PRE_QUEUE", score: deps.random.next() }
          : { kind: "SEQUENCE" };
      // A refresh, second tab or retry by an admitted session must not queue it again: the next
      // tick would re-admit it with a new jti and revoke the admission it is using. A slot whose
      // admission expired is freed inside the same atomic join (see QueueStore.join), never by a
      // separate release that could free a slot granted in between.
      const outcome = await deps.store.join(event.id, sessionId, score, now);
      return outcome.status === "QUEUED" ? queued(outcome.position) : outcome;
    },

    async status(eventId, sessionId) {
      // The queue first: an admission moves the session from the queue to a slot, so one that falls
      // between the reads is still seen. The other way round both reads would miss the session.
      const position = await deps.store.position(eventId, sessionId);
      if (position !== null) {
        return queued(position);
      }
      const now = deps.clock.now();
      if (await deps.store.heartbeat(eventId, sessionId, now)) {
        const admission = await deps.store.admission(eventId, sessionId, now);
        // null when the slot was freed since the heartbeat or its admission expired before the
        // reaper ran: either way the session is not admitted.
        if (admission !== null) {
          return { status: "ADMITTED", admission };
        }
      }
      return { status: "NOT_QUEUED" };
    },

    async leave(eventId, sessionId) {
      return { left: await deps.store.leave(eventId, sessionId) };
    },

    heartbeat(eventId, sessionId) {
      return deps.store.heartbeat(eventId, sessionId, deps.clock.now());
    },

    async admitTick(event, limits) {
      const now = deps.clock.now();
      // The pre-queue is ordered at random so arriving early gains nothing (ADR 0008); admitting
      // before onSaleAt would serve it first come, first served, so nobody is admitted until then.
      if (now.getTime() < event.onSaleAt.getTime()) {
        return [];
      }
      // A tick admits at most the burst, so one fresh id per possible admission is enough.
      return deps.store.admit(event.id, {
        now,
        admitRate: limits.admitRate,
        maxActive: limits.maxActive,
        admissionTtlMs: ADMISSION_TTL_MS,
        jtis: Array.from({ length: Math.ceil(limits.admitRate) }, () => deps.newId()),
      });
    },

    async reap(eventId) {
      const now = deps.clock.now();
      const budget = deps.reapBudget ?? REAP_BUDGET;
      const request = {
        now,
        idleBefore: new Date(now.getTime() - SLOT_IDLE_TIMEOUT_MS),
        batchSize: budget.batchSize,
      };
      // Separate calls, not one long script: other queue operations on the event run between
      // them. Every call is atomic on its own, so a slot heartbeated or re-admitted in between is
      // judged by its new state. One `now` keeps the pass's cutoffs fixed.
      const freed: string[] = [];
      for (let call = 0; call < budget.maxBatches; call += 1) {
        const batch = await deps.store.reap(eventId, request);
        freed.push(...batch.freed);
        if (!batch.more) {
          break;
        }
      }
      return freed;
    },

    releaseSlot(eventId, sessionId) {
      return deps.store.releaseSlot(eventId, sessionId);
    },

    isAdmitted(eventId, jti) {
      return deps.store.isAdmitted(eventId, jti, deps.clock.now());
    },

    counts(eventId) {
      return deps.store.counts(eventId);
    },
  };
}
