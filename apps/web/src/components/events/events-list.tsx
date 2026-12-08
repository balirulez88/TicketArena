"use client";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useTRPC } from "@/trpc/react";
import { EventCard } from "./event-card";

export function EventsList() {
  const trpc = useTRPC();
  const events = useQuery(trpc.events.list.queryOptions());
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
  if (events.data.length === 0) {
    return <p className="text-muted-foreground">{t("empty")}</p>;
  }
  return (
    <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {events.data.map((event) => (
        <li key={event.id}>
          <EventCard event={event} />
        </li>
      ))}
    </ul>
  );
}
