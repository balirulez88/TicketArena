import type { inferRouterOutputs } from "@trpc/server";
import { MapPin } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Link } from "@/i18n/navigation";
import type { AppRouter } from "@/server/routers/_app";
import { EventStart } from "./event-start";
import { OnSaleStatus } from "./on-sale-status";

export type EventSummary = inferRouterOutputs<AppRouter>["events"]["list"]["items"][number];

/**
 * One event as the home page and the events list show it. The link's name is the event name
 * alone, so links stay findable by name.
 */
export function EventCard({ event }: { readonly event: EventSummary }) {
  return (
    <article aria-label={event.name} className="h-full">
      <Card className="h-full transition-shadow focus-within:shadow-md hover:shadow-md">
        <CardHeader>
          <CardTitle className="text-lg">
            <Link href={`/events/${event.id}`} className="hover:underline">
              {event.name}
            </Link>
          </CardTitle>
          <CardDescription className="flex items-center gap-1">
            <MapPin aria-hidden="true" className="size-4" />
            {event.venueName}
          </CardDescription>
        </CardHeader>
        <CardContent className="mt-auto flex flex-col gap-2">
          <EventStart startsAt={event.startsAt} timeZone={event.timeZone} />
          <OnSaleStatus onSaleAt={event.onSaleAt} />
        </CardContent>
      </Card>
    </article>
  );
}
