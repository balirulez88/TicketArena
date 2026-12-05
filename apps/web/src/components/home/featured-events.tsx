"use client";

import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { useEffect, useReducer } from "react";
import { EventCard, type EventSummary } from "@/components/events/event-card";
import { buttonVariants } from "@/components/ui/button";
import { useTRPC } from "@/trpc/react";

const FEATURED_COUNT = 3;
/** setTimeout fires at once for longer delays; a later sale is waited for in steps. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * The events worth a visitor's attention right now, chosen from `events.list` on the client so the
 * catalog needs no "featured" field: sales already open (the most recently opened first), then the
 * next sales to open. Judged on the visitor's clock, like the on-sale status: only a hint.
 */
function pickFeatured(events: readonly EventSummary[], now: number): EventSummary[] {
  const onSaleAt = (event: EventSummary) => event.onSaleAt.getTime();
  const onSale = events
    .filter((event) => onSaleAt(event) <= now)
    .sort((a, b) => onSaleAt(b) - onSaleAt(a));
  const upcoming = events
    .filter((event) => onSaleAt(event) > now)
    .sort((a, b) => onSaleAt(a) - onSaleAt(b));
  return [...onSale, ...upcoming].slice(0, FEATURED_COUNT);
}

/**
 * Re-renders when the next listed sale opens, so a page left open re-picks the featured events and
 * their on-sale status from the same data, without a refetch. Every delay is counted from a fresh
 * clock, so late or refetched data is never judged against the time an earlier answer arrived.
 */
function useRenderAtNextSale(events: readonly EventSummary[] | undefined): void {
  const [, wake] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const now = Date.now();
      const next = events
        ?.map((event) => event.onSaleAt.getTime())
        .filter((at) => at > now)
        .reduce((a, b) => Math.min(a, b), Number.POSITIVE_INFINITY);
      if (next === undefined || next === Number.POSITIVE_INFINITY) {
        return;
      }
      timer = setTimeout(
        () => {
          wake();
          schedule();
        },
        Math.min(next - now, MAX_TIMER_MS),
      );
    };
    schedule();
    return () => clearTimeout(timer);
  }, [events]);
}

export function FeaturedEvents() {
  const trpc = useTRPC();
  const events = useQuery(trpc.events.list.queryOptions());

  return (
    <section aria-labelledby="featured-events" className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <h2 id="featured-events" className="font-semibold text-2xl tracking-tight">
          Featured events
        </h2>
        <Link href="/events" className={buttonVariants({ variant: "outline", size: "sm" })}>
          All events
          <ArrowRight aria-hidden="true" />
        </Link>
      </div>
      <FeaturedList events={events} />
    </section>
  );
}

function FeaturedList({ events }: { readonly events: UseQueryResult<EventSummary[], unknown> }) {
  useRenderAtNextSale(events.data);
  if (events.isPending) {
    return <p className="text-muted-foreground">Loading events…</p>;
  }
  if (events.isError) {
    return (
      <p role="alert" className="text-destructive">
        Events could not be loaded.
      </p>
    );
  }
  const featured = pickFeatured(events.data, Date.now());
  if (featured.length === 0) {
    return <p className="text-muted-foreground">No events yet.</p>;
  }
  return (
    <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {featured.map((event) => (
        <li key={event.id}>
          <EventCard event={event} />
        </li>
      ))}
    </ul>
  );
}
