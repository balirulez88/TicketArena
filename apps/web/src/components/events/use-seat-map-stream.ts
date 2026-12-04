"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { seatMapOutput } from "@/server/routers/catalog-schemas";
import { useTRPC } from "@/trpc/react";

/** A connection without any message for this long is dead; the server sends one every 5 s. */
const SILENCE_MS = 15_000;
/** The pause before a connection the browser gave up on (a refusal) is opened again. */
const REOPEN_MS = 10_000;
/** A `seats.map` answer newer than this may show a change that the stream is about to send. */
const SETTLE_MS = 2_000;

function parseSeatMap(data: string) {
  try {
    return seatMapOutput.safeParse(JSON.parse(data)).data;
  } catch {
    return undefined;
  }
}

/**
 * Keeps the `seats.map` cache entry current from the event's seat map stream while `enabled`.
 * Returns whether the stream is live: a seat map arrived on the current connection and nothing has
 * gone wrong since. Whenever it is not, the caller has to poll.
 */
export function useSeatMapStream(eventId: string, enabled: boolean): boolean {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [isLive, setIsLive] = useState(false);

  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") {
      return;
    }
    const queryKey = trpc.seats.map.queryKey({ eventId });
    let live = false;
    /** The stream's last seats, as the cache holds them. */
    let streamed: ReturnType<typeof parseSeatMap>;
    let source: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = (action: () => void, delayMs: number) => {
      clearTimeout(timer);
      timer = setTimeout(action, delayMs);
    };
    const expectMessage = () => schedule(reopenLater, SILENCE_MS);

    const endLive = () => {
      if (live) {
        live = false;
        // The seats were current until now, so a refresh that failed meanwhile must not be reported
        // once polling takes over: writing the same data clears the query's error.
        queryClient.setQueryData(queryKey, (seatMap) => seatMap);
        setIsLive(false);
      }
    };

    const reopenLater = () => {
      source?.close();
      endLive();
      schedule(open, REOPEN_MS);
    };

    const onSeatMap = (event: MessageEvent<string>) => {
      const seatMap = parseSeatMap(event.data);
      if (seatMap === undefined) {
        reopenLater();
        return;
      }
      // An answer still on its way may be older than this map. The cancel restores the cache to
      // what it was before that request, synchronously, so it has to come before the write.
      void queryClient.cancelQueries({ queryKey });
      streamed = queryClient.setQueryData(queryKey, seatMap);
      live = true;
      setIsLive(true);
      expectMessage();
    };

    // The refresh after the buyer's own action can catch a state that begins and ends between two
    // reads of the stream. The server then has nothing new to send, so its last seats come back here.
    const onKeepAlive = () => {
      const cached = queryClient.getQueryState(queryKey);
      if (
        live &&
        cached !== undefined &&
        cached.data !== streamed &&
        Date.now() - cached.dataUpdatedAt > SETTLE_MS
      ) {
        queryClient.setQueryData(queryKey, streamed);
      }
      expectMessage();
    };

    const open = () => {
      const opened = new EventSource(`/api/seat-map/stream?eventId=${encodeURIComponent(eventId)}`);
      source = opened;
      opened.addEventListener("seat-map", onSeatMap);
      opened.addEventListener("keep-alive", onKeepAlive);
      opened.addEventListener("error", () => {
        if (opened.readyState === EventSource.CLOSED) {
          reopenLater();
        } else {
          // The browser reconnects by itself, as after the server's planned close.
          endLive();
          expectMessage();
        }
      });
      expectMessage();
    };

    open();
    return () => {
      clearTimeout(timer);
      source?.close();
      endLive();
    };
  }, [enabled, eventId, queryClient, trpc]);

  return isLive;
}
