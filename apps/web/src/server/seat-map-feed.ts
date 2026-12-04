export interface SeatMapFeedConfig {
  /** The event's current seat map as text, or `undefined` for an unknown event. */
  readonly read: (eventId: string) => Promise<string | undefined>;
  /** Called at most once per read, also when it first hangs and then fails. */
  readonly onFailure: (eventId: string, error: unknown) => void;
  readonly readIntervalMs: number;
  readonly readTimeoutMs: number;
  /** When a read that has not settled stops blocking its event; longer than `readTimeoutMs`. */
  readonly readAbandonMs: number;
}

export interface SeatMapViewer {
  /** The result of each read that succeeded, changed or not. */
  readonly onMap: (map: string) => void;
  /** Called at most once; the viewer has already left then. */
  readonly onEnd: (reason: "unknown-event" | "failed") => void;
}

export interface SeatMapFeed {
  /** Returns how the viewer leaves; leaving twice is harmless. */
  readonly join: (eventId: string, viewer: SeatMapViewer) => () => void;
}

interface Watch {
  readonly eventId: string;
  /** Each viewer with the time it joined. */
  readonly viewers: Map<SeatMapViewer, number>;
  /** The last read's result; kept only while someone watches. */
  map: string | undefined;
  readStartedAt: number;
  reading: boolean;
  /** Whether the last read exceeded its time limit, and so was already reported. */
  timedOut: boolean;
  /** The next read, or the time limit of the running one. Set only while someone watches. */
  timer: NodeJS.Timeout | undefined;
}

/**
 * One reader per watched event for all its viewers in this process. Reads of an event start at
 * least `readIntervalMs` apart, whoever joins or leaves in between, and do not overlap, except that
 * a read still unsettled after `readAbandonMs` is given up. The read behind a viewer's first map
 * started at most one interval before the viewer joined.
 */
export function createSeatMapFeed({
  read,
  onFailure,
  readIntervalMs,
  readTimeoutMs,
  readAbandonMs,
}: SeatMapFeedConfig): SeatMapFeed {
  const watches = new Map<string, Watch>();

  /**
   * A watch outlives its last viewer, without a timer, so that rejoining cannot read sooner. It is
   * dropped here, by a later join, once it no longer delays anything. A read that never settles (a
   * lost database socket) must not block its event for ever, so its watch is dropped too: the next
   * viewers get a new one, and whatever the old read still does reaches only the dropped watch.
   */
  function forgetIdle(now: number): void {
    for (const [eventId, watch] of watches) {
      const keepMs = watch.reading ? readAbandonMs : readIntervalMs;
      if (watch.viewers.size === 0 && now - watch.readStartedAt >= keepMs) {
        watches.delete(eventId);
      }
    }
  }

  function watchOf(eventId: string): Watch {
    const existing = watches.get(eventId);
    if (existing !== undefined) {
      return existing;
    }
    const watch: Watch = {
      eventId,
      viewers: new Map(),
      map: undefined,
      readStartedAt: Number.NEGATIVE_INFINITY,
      reading: false,
      timedOut: false,
      timer: undefined,
    };
    watches.set(eventId, watch);
    return watch;
  }

  function schedule(watch: Watch): void {
    clearTimeout(watch.timer);
    const { reading } = watch;
    const dueAt = watch.readStartedAt + (reading ? readTimeoutMs : readIntervalMs);
    watch.timer = setTimeout(
      () => (reading ? onTimeout(watch) : void readOnce(watch)),
      Math.max(0, Math.ceil(dueAt - performance.now())),
    );
  }

  function stop(watch: Watch): void {
    clearTimeout(watch.timer);
    watch.timer = undefined;
    watch.map = undefined;
  }

  function endAll(watch: Watch, reason: "unknown-event" | "failed"): void {
    const viewers = [...watch.viewers.keys()];
    watch.viewers.clear();
    stop(watch);
    for (const viewer of viewers) {
      viewer.onEnd(reason);
    }
  }

  /**
   * The hanging read cannot be cancelled, so it stays the event's running read until it settles or
   * is given up: viewers are turned away meanwhile, and at most one query per `readAbandonMs` can
   * pile up on the pool.
   */
  function onTimeout(watch: Watch): void {
    if (!watch.timedOut) {
      watch.timedOut = true;
      onFailure(watch.eventId, new Error(`Seat map read exceeded ${readTimeoutMs} ms`));
    }
    endAll(watch, "failed");
  }

  async function readOnce(watch: Watch): Promise<void> {
    watch.reading = true;
    watch.timedOut = false;
    watch.readStartedAt = performance.now();
    schedule(watch);
    try {
      const map = await read(watch.eventId);
      watch.reading = false;
      publish(watch, map);
    } catch (error) {
      watch.reading = false;
      if (!watch.timedOut) {
        onFailure(watch.eventId, error);
      }
      endAll(watch, "failed");
    }
  }

  function publish(watch: Watch, map: string | undefined): void {
    if (map === undefined) {
      endAll(watch, "unknown-event");
      return;
    }
    if (watch.viewers.size === 0) {
      return;
    }
    watch.map = map;
    for (const [viewer, joinedAt] of watch.viewers) {
      if (joinedAt - watch.readStartedAt <= readIntervalMs) {
        viewer.onMap(map);
      }
    }
    schedule(watch);
  }

  return {
    join: (eventId, viewer) => {
      const now = performance.now();
      forgetIdle(now);
      const watch = watchOf(eventId);
      watch.viewers.set(viewer, now);
      if (watch.viewers.size === 1) {
        schedule(watch);
      } else if (
        watch.map !== undefined &&
        !watch.reading &&
        now - watch.readStartedAt <= readIntervalMs
      ) {
        viewer.onMap(watch.map);
      }
      return () => {
        if (watch.viewers.delete(viewer) && watch.viewers.size === 0) {
          stop(watch);
        }
      };
    },
  };
}
