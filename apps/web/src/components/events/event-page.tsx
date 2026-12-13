"use client";

import { useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { useLocale, useTranslations } from "next-intl";
import { HoldControls } from "@/components/hold/hold-controls";
import { QUEUE_POLL_MS, QueuePanel, useQueueStatus } from "@/components/queue/queue-room";
import { SeatMap } from "@/components/seat-map/seat-map";
import { SeatSelectionProvider } from "@/components/seat-map/seat-selection";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatPrice } from "@/lib/format";
import type { AppRouter } from "@/server/routers/_app";
import { useTRPC } from "@/trpc/react";
import { EventStart } from "./event-start";
import { OnSaleStatus } from "./on-sale-status";
import { useSeatMapStream } from "./use-seat-map-stream";

type EventDetail = inferRouterOutputs<AppRouter>["events"]["get"];

function EventDetails({ event }: { readonly event: EventDetail }) {
  const t = useTranslations("EventPage");
  const locale = useLocale();
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h1 className="text-3xl tracking-tight">{event.name}</h1>
        </CardTitle>
        <CardDescription>{event.venueName}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <EventStart startsAt={event.startsAt} timeZone={event.timeZone} />
        <OnSaleStatus onSaleAt={event.onSaleAt} />
        <Table>
          <TableCaption>{t("prices")}</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t("section")}</TableHead>
              <TableHead scope="col">{t("price")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {event.sections.map((section) => (
              <TableRow key={section.id}>
                <TableCell>{section.name}</TableCell>
                <TableCell>{formatPrice(section.priceMinor, section.currency, locale)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

/**
 * The seat map and the hold controls under it. Once admitted the map follows the seat map stream,
 * so seats taken by others show up while the buyer chooses; while the stream is not live it polls
 * every 3 s like `queue.status`.
 * A failed background refresh keeps the last seats on screen: the hold controls own the live
 * hold, the checkout and its idempotency key, so unmounting them on a transient error would lose
 * purchase state the server still has.
 */
function EventSeats({
  eventId,
  admitted,
}: {
  readonly eventId: string;
  readonly admitted: boolean;
}) {
  const trpc = useTRPC();
  const live = useSeatMapStream(eventId, admitted);
  const t = useTranslations("EventPage");
  const seatMap = useQuery(
    trpc.seats.map.queryOptions(
      { eventId },
      admitted
        ? {
            staleTime: 0,
            refetchInterval: live ? false : QUEUE_POLL_MS,
            refetchOnWindowFocus: !live,
            refetchOnReconnect: !live,
          }
        : {},
    ),
  );

  if (seatMap.isPending) {
    return <p className="text-muted-foreground">{t("seatsLoading")}</p>;
  }
  if (seatMap.data === undefined) {
    return (
      <p role="alert" className="text-destructive">
        {t("seatsFailed")}
      </p>
    );
  }
  return (
    <>
      {seatMap.isError && !live ? (
        <p role="status" className="text-muted-foreground text-sm">
          {t("seatsStale")}
        </p>
      ) : null}
      <SeatMap seats={seatMap.data.seats} />
      <HoldControls eventId={eventId} seats={seatMap.data.seats} admitted={admitted} />
    </>
  );
}

/** Joining the queue, the queue room, and the seat map with holding once admitted. */
function BuyingFlow({ eventId }: { readonly eventId: string }) {
  const queue = useQueueStatus(eventId);
  const t = useTranslations("EventPage");
  return (
    <>
      <QueuePanel eventId={eventId} queue={queue} />
      <section aria-labelledby="seat-map-heading" className="flex flex-col gap-4">
        <h2 id="seat-map-heading" className="font-semibold text-xl">
          {t("seatMap")}
        </h2>
        <EventSeats eventId={eventId} admitted={queue.phase === "ADMITTED"} />
      </section>
    </>
  );
}

/** A malformed id in the URL is as missing to a visitor as an unknown one. */
function isMissing(code: string | undefined): boolean {
  return code === "NOT_FOUND" || code === "BAD_REQUEST";
}

export function EventPage({ eventId }: { readonly eventId: string }) {
  const trpc = useTRPC();
  const event = useQuery(trpc.events.get.queryOptions({ eventId }));
  const t = useTranslations("EventPage");

  if (event.isPending) {
    return <p className="text-muted-foreground">{t("loading")}</p>;
  }
  // Only a first load without data replaces the page: a failed refetch keeps the event, and the
  // buying flow under it, on screen.
  if (event.data === undefined) {
    return (
      <p role="alert" className="text-destructive">
        {isMissing(event.error?.data?.code) ? t("notFound") : t("loadFailed")}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-8">
      <EventDetails event={event.data} />
      {/* Keyed by event so moving to another event starts with an empty selection. */}
      <SeatSelectionProvider key={eventId}>
        <BuyingFlow eventId={eventId} />
      </SeatSelectionProvider>
    </div>
  );
}
