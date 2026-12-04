import type { Logger } from "@ticketarena/contracts";
import type { PrismaClient } from "@ticketarena/db";
import type { CatalogLimit } from "./catalog-rate-limit";
import { seatMapInput } from "./routers/catalog-schemas";
import { readSeatMap } from "./seat-map";
import { createSeatMapFeed } from "./seat-map-feed";

export interface SeatMapStreamTimings {
  /** The least time between the starts of two reads of one event. */
  readonly readIntervalMs: number;
  /** How long a read may take before its viewers are disconnected. */
  readonly readTimeoutMs: number;
  /** How long a read that never settles keeps new viewers of its event out. */
  readonly readAbandonMs: number;
  readonly keepAliveMs: number;
  /** When the server closes a connection; must stay below the route's `maxDuration`. */
  readonly lifetimeMs: number;
}

export const DEFAULT_SEAT_MAP_STREAM_TIMINGS: SeatMapStreamTimings = {
  readIntervalMs: 1000,
  readTimeoutMs: 10_000,
  readAbandonMs: 60_000,
  keepAliveMs: 5000,
  lifetimeMs: 240_000,
};

export interface SeatMapStreamConfig {
  /** Called once per read. */
  readonly db: () => PrismaClient;
  readonly catalogLimit: CatalogLimit;
  readonly logger: Logger;
  /** Production uses the defaults; tests inject shorter ones. */
  readonly timings?: Partial<SeatMapStreamTimings>;
  /**
   * The most connections open at once in this process. The catalog limit counts only attempts, so
   * without this one client could pile up connections for their whole lifetime.
   */
  readonly maxConnections?: number;
}

/** How soon a browser reconnects after the server closed the connection. */
const RETRY_MS = 1000;

// `no-transform` also keeps Next.js from compressing, and so buffering, the messages.
const STREAM_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store, no-transform",
  "x-accel-buffering": "no",
} as const;

// With data on purpose: a browser's EventSource drops an event without any.
const KEEP_ALIVE = "event: keep-alive\ndata: {}\n\n";

function refusal(status: number, error: string, headers: Record<string, string> = {}): Response {
  return Response.json({ error }, { status, headers: { "cache-control": "no-store", ...headers } });
}

/**
 * Answers a request for an event's live seat map with server-sent events: first the full seat map,
 * then a new full one whenever a seat changed. All connections of one event share one reader, so
 * one process must build this once.
 */
export function createSeatMapStream({
  db,
  catalogLimit,
  logger,
  timings,
  maxConnections = 500,
}: SeatMapStreamConfig): (request: Request) => Promise<Response> {
  const { readIntervalMs, readTimeoutMs, readAbandonMs, keepAliveMs, lifetimeMs } = {
    ...DEFAULT_SEAT_MAP_STREAM_TIMINGS,
    ...timings,
  };
  const feed = createSeatMapFeed({
    read: async (eventId) => {
      const map = await readSeatMap(db(), eventId);
      return map === undefined ? undefined : JSON.stringify(map);
    },
    onFailure: (eventId, error) =>
      logger.error({ err: error, eventId }, "seat map stream ended: the read failed"),
    readIntervalMs,
    readTimeoutMs,
    readAbandonMs,
  });

  let connections = 0;

  /** Answers once the first map is there, so a refusal can still be an HTTP status. */
  function open(eventId: string, signal: AbortSignal): Promise<Response> {
    connections += 1;
    return new Promise((resolve) => {
      const encoder = new TextEncoder();
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      let latest: string | undefined;
      let sent: string | undefined;
      let released = false;

      const enqueue = (message: string) => controller?.enqueue(encoder.encode(message));
      const hasRoom = () => (controller?.desiredSize ?? 0) > 0;

      // A slow client has at most one message queued; the maps it missed are never sent.
      const sendLatest = () => {
        if (latest !== undefined && latest !== sent && hasRoom()) {
          const retry = sent === undefined ? `retry: ${RETRY_MS}\n` : "";
          // Set first: `enqueue` may call `pull`, and so this function, before it returns.
          sent = latest;
          enqueue(`${retry}event: seat-map\ndata: ${latest}\n\n`);
        }
      };

      const body = new ReadableStream<Uint8Array>({
        start: (created) => {
          controller = created;
        },
        pull: sendLatest,
        cancel: () => release(),
      });

      const onAbort = () => end(refusal(499, "Client closed the connection"));

      const release = () => {
        released = true;
        connections -= 1;
        leave();
        clearInterval(keepAlive);
        clearTimeout(deadline);
        signal.removeEventListener("abort", onAbort);
      };

      /** The refusal is the answer only if the connection never opened. */
      const end = (refused: Response) => {
        if (released) {
          return;
        }
        release();
        controller?.close();
        resolve(refused);
      };

      const keepAlive = setInterval(() => {
        if (sent !== undefined && hasRoom()) {
          enqueue(KEEP_ALIVE);
        }
      }, keepAliveMs);
      const deadline = setTimeout(
        () => end(refusal(503, "The seat map is not available in time")),
        lifetimeMs,
      );
      signal.addEventListener("abort", onAbort);

      const leave = feed.join(eventId, {
        onMap: (map) => {
          const isFirst = latest === undefined;
          latest = map;
          sendLatest();
          if (isFirst) {
            resolve(new Response(body, { headers: STREAM_HEADERS }));
          }
        },
        onEnd: (reason) =>
          end(
            reason === "unknown-event"
              ? refusal(404, "Event not found")
              : refusal(500, "Internal server error"),
          ),
      });
    });
  }

  return async (request) => {
    const decision = await catalogLimit(request.headers);
    if (!decision.allowed) {
      const retryAfter = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
      return refusal(429, "Too many catalog queries", { "retry-after": String(retryAfter) });
    }
    const input = seatMapInput.safeParse({
      eventId: new URL(request.url).searchParams.get("eventId"),
    });
    if (!input.success) {
      return refusal(400, "eventId must be a UUID");
    }
    // An abort before this point fires no event any more.
    if (request.signal.aborted) {
      return refusal(499, "Client closed the connection");
    }
    return connections >= maxConnections
      ? refusal(503, "Too many open seat maps")
      : open(input.data.eventId, request.signal);
  };
}
