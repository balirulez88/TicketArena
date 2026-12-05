import { FeaturedEvents } from "@/components/home/featured-events";
import { ApiStatus } from "./api-status";

export default function HomePage() {
  return (
    <main className="mx-auto flex max-w-6xl flex-col gap-12 px-4 py-12 sm:py-16">
      <section className="flex flex-col gap-4">
        <h1 className="font-semibold text-4xl tracking-tight sm:text-5xl">TicketArena</h1>
        <p className="max-w-2xl text-lg text-muted-foreground">
          Fair, high-traffic ticket sales behind a digital waiting room. Join the queue when a sale
          opens and hold your seats on a live seat map.
        </p>
      </section>
      <FeaturedEvents />
      <ApiStatus />
    </main>
  );
}
