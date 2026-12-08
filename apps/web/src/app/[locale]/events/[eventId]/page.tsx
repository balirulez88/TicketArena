import { getTranslations } from "next-intl/server";
import { EventPage } from "@/components/events/event-page";
import { Link } from "@/i18n/navigation";

export default async function EventRoute({
  params,
}: {
  readonly params: Promise<{ eventId: string }>;
}) {
  const { eventId } = await params;
  const t = await getTranslations("Events");
  return (
    <main className="mx-auto flex max-w-4xl flex-col gap-6 px-4 py-12">
      <Link href="/events" className="text-muted-foreground text-sm hover:underline">
        {t("backToEvents")}
      </Link>
      <EventPage eventId={eventId} />
    </main>
  );
}
