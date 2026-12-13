"use client";

import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import { ArrowRight } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useReducer } from "react";
import { EventCard, type EventSummary } from "@/components/events/event-card";
import { buttonVariants } from "@/components/ui/button";
import { Link } from "@/i18n/navigation";
import type { AppRouter } from "@/server/routers/_app";
import { useTRPC } from "@/trpc/react";

const FEATURED_COUNT = 3;
/** setTimeout fires at once for longer delays; a later sale is waited for in steps. */
const MAX_TIMER_MS = 2_147_483_647;

type EventListPage = inferRouterOutputs<AppRouter>["events"]["list"];

/**
 * The events worth a visitor's attention right now, chosen from the first page of `events.list`
 * (the soonest future events, the page the catalog cache serves) on the client so the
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
 * The clock this render picks the featured events on, and a re-render when the next listed sale
 * after it opens, so a page left open re-picks them and their on-sale status from the same data,
 * without a refetch. The next sale is the one after the render's clock, not after the effect's: a
 * sale opening in between would otherwise never wake it. The delay itself is counted from a fresh
 * clock, and one already due wakes at once.
 */
function useClockWithWakeUp(events: readonly EventSummary[] | undefined): number {
  const [, wake] = useReducer((count: number) => count + 1, 0);
  const renderedAt = Date.now();
  useEffect(() => {
    const next = events
      ?.map((event) => event.onSaleAt.getTime())
      .filter((at) => at > renderedAt)
      .reduce((a, b) => Math.min(a, b), Number.POSITIVE_INFINITY);
    if (next === undefined || next === Number.POSITIVE_INFINITY) {
      return;
    }
    const delay = Math.min(Math.max(0, next - Date.now()), MAX_TIMER_MS);
    const timer = setTimeout(() => wake(), delay);
    return () => clearTimeout(timer);
  }, [events, renderedAt]);
  return renderedAt;
}

export function FeaturedEvents() {
  const trpc = useTRPC();
  const events = useQuery(trpc.events.list.queryOptions());
  const t = useTranslations("Home");

  return (
    <section aria-labelledby="featured-events" className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <h2 id="featured-events" className="font-semibold text-2xl tracking-tight">
          {t("featured")}
        </h2>
        <Link href="/events" className={buttonVariants({ variant: "outline", size: "sm" })}>
          {t("allEvents")}
          <ArrowRight aria-hidden="true" />
        </Link>
      </div>
      <FeaturedList events={events} />
    </section>
  );
}

function FeaturedList({ events }: { readonly events: UseQueryResult<EventListPage, unknown> }) {
  const now = useClockWithWakeUp(events.data?.items);
  const t = useTranslations("Events");
  if (events.isPending) {
    return <p className="text-muted-foreground">{t("loading")}</p>;
  }
  if (events.isError) {
    return (
      <p role="alert" className="text-destructive">
        {t("loadFailed")}
      </p>
    );
  }
  const featured = pickFeatured(events.data.items, now);
  if (featured.length === 0) {
    return <p className="text-muted-foreground">{t("empty")}</p>;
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
