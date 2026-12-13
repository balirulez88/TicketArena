import type { Metadata } from "next";
import { useTranslations } from "next-intl";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { EventsList } from "@/components/events/events-list";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Metadata");
  return { title: t("eventsTitle") };
}

export default function EventsPage() {
  const t = useTranslations("Events");
  return (
    <main className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-12">
      <h1 className="font-semibold text-3xl tracking-tight">{t("title")}</h1>
      {/* The list reads its filters from the URL query string, known only in the browser. */}
      <Suspense fallback={<p className="text-muted-foreground">{t("loading")}</p>}>
        <EventsList />
      </Suspense>
    </main>
  );
}
