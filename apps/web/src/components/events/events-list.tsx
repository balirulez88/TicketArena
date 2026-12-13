"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { useTRPC } from "@/trpc/react";
import { EventCard } from "./event-card";
import {
  EVENT_CATEGORIES,
  type EventFilters,
  filtersFromQuery,
  filtersToQuery,
} from "./event-filters";

/** What the form's fields hold while the visitor edits them; applied only on submit. */
interface Draft {
  readonly q: string;
  readonly category: string;
  readonly city: string;
  readonly from: string;
  readonly to: string;
  readonly availableOnly: boolean;
}

function draftOf(filters: EventFilters): Draft {
  return {
    q: filters.q ?? "",
    category: filters.category ?? "",
    city: filters.city ?? "",
    from: filters.from ?? "",
    to: filters.to ?? "",
    availableOnly: filters.availableOnly ?? false,
  };
}

/**
 * Writes the applied filters into the address bar, so the URL shared or reloaded shows the same
 * results. `replaceState` keeps one history entry for the page; Next.js keeps its router in step
 * with the native history API.
 */
function showInUrl(filters: EventFilters): void {
  const query = filtersToQuery(filters);
  window.history.replaceState(
    window.history.state,
    "",
    `${window.location.pathname}${query === "" ? "" : `?${query}`}`,
  );
}

export function EventsList() {
  const query = useSearchParams()?.toString() ?? "";
  const [applied, setApplied] = useState<EventFilters>(() =>
    filtersFromQuery(new URLSearchParams(query)),
  );
  const [draft, setDraft] = useState<Draft>(() => draftOf(applied));
  // Next.js keeps this component mounted on a navigation to the same page with another query (the
  // header's Events link, back and forward), so a changed query is applied here, during render:
  // the URL stays what a shared or reloaded page shows. The query this component wrote itself
  // already matches `applied` and changes nothing.
  const [seenQuery, setSeenQuery] = useState(query);
  if (query !== seenQuery) {
    setSeenQuery(query);
    const fromUrl = filtersFromQuery(new URLSearchParams(query));
    if (filtersToQuery(fromUrl) !== filtersToQuery(applied)) {
      setApplied(fromUrl);
      setDraft(draftOf(fromUrl));
    }
  }
  const t = useTranslations("Events");

  const apply = (filters: EventFilters) => {
    setApplied(filters);
    setDraft(draftOf(filters));
    showInUrl(filters);
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // The same rules as a URL: whatever `events.list` would refuse is left out.
    apply(
      filtersFromQuery(
        new URLSearchParams({
          q: draft.q,
          category: draft.category,
          city: draft.city,
          from: draft.from,
          to: draft.to,
          availableOnly: String(draft.availableOnly),
        }),
      ),
    );
  };

  const field = (name: Exclude<keyof Draft, "availableOnly">) => ({
    name,
    value: draft[name],
    onChange: (event: { target: { value: string } }) =>
      setDraft((current) => ({ ...current, [name]: event.target.value })),
  });

  const inputClass =
    "h-9 rounded-md border border-input bg-background px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <div className="flex flex-col gap-6">
      {/* A named form inside the search landmark: assistive technology finds both. */}
      <search>
        <form
          aria-label={t("searchLabel")}
          onSubmit={onSubmit}
          className="flex flex-wrap items-end gap-3"
        >
          <label className="flex flex-col gap-1 text-sm">
            {t("query")}
            <input type="search" className={inputClass} {...field("q")} />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            {t("category")}
            <select className={inputClass} {...field("category")}>
              <option value="">{t("allCategories")}</option>
              {EVENT_CATEGORIES.map((category) => (
                <option key={category} value={category}>
                  {t(`category${category}`)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            {t("city")}
            <input type="text" className={inputClass} {...field("city")} />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            {t("from")}
            <input type="date" className={inputClass} {...field("from")} />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            {t("to")}
            <input type="date" className={inputClass} {...field("to")} />
          </label>
          <label className="flex h-9 items-center gap-2 text-sm">
            <input
              type="checkbox"
              name="availableOnly"
              checked={draft.availableOnly}
              onChange={(event) =>
                setDraft((current) => ({ ...current, availableOnly: event.target.checked }))
              }
            />
            {t("availableOnly")}
          </label>
          <div className="flex gap-2">
            <Button type="submit">{t("search")}</Button>
            <Button type="button" variant="outline" onClick={() => apply({})}>
              {t("clear")}
            </Button>
          </div>
        </form>
      </search>
      <EventResults filters={applied} />
    </div>
  );
}

function EventResults({ filters }: { readonly filters: EventFilters }) {
  const trpc = useTRPC();
  const events = useInfiniteQuery(
    trpc.events.list.infiniteQueryOptions(filters, {
      getNextPageParam: (page) => page.nextCursor,
    }),
  );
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
  const items = events.data.pages.flatMap((page) => page.items);
  if (items.length === 0) {
    return (
      <p className="text-muted-foreground">
        {filtersToQuery(filters) === "" ? t("empty") : t("noMatches")}
      </p>
    );
  }
  return (
    <div className="flex flex-col items-center gap-6">
      <ul className="grid w-full gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((event) => (
          <li key={event.id}>
            <EventCard event={event} />
          </li>
        ))}
      </ul>
      {events.hasNextPage ? (
        <Button
          type="button"
          variant="outline"
          disabled={events.isFetchingNextPage}
          onClick={() => void events.fetchNextPage()}
        >
          {events.isFetchingNextPage ? t("loadingMore") : t("loadMore")}
        </Button>
      ) : null}
    </div>
  );
}
