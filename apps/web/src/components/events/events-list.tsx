"use client";

import { useQuery } from "@tanstack/react-query";
import { useTRPC } from "@/trpc/react";
import { EventCard } from "./event-card";

export function EventsList() {
  const trpc = useTRPC();
  const events = useQuery(trpc.events.list.queryOptions());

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
  if (events.data.length === 0) {
    return <p className="text-muted-foreground">No events yet.</p>;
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
