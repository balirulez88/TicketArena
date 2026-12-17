import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { MockMailboxList, MockMailboxUnlockForm } from "@/components/mock-mailbox/mock-mailbox";
import { isLocale, routing } from "@/i18n/routing";
import { parseMockMailboxEnv } from "@/server/env";
import { MOCK_MAILBOX_COOKIE, openMockMailbox } from "@/server/mock-mailbox";
import { sharedBooking } from "@/server/trpc";

export const dynamic = "force-dynamic";

/**
 * The mock mailbox page (ticket 87): not found unless the mailbox is enabled, the key form until
 * the browser holds the mailbox cookie, then the recorded emails.
 */
export default async function MockMailboxRoute({
  params,
  searchParams,
}: {
  readonly params: Promise<{ locale: string }>;
  readonly searchParams: Promise<{ error?: string | string[] }>;
}) {
  const view = await openMockMailbox(
    { settings: () => parseMockMailboxEnv(process.env), db: sharedBooking.db },
    (await cookies()).get(MOCK_MAILBOX_COOKIE)?.value,
  );
  if (view.kind === "disabled") {
    notFound();
  }
  const requested = (await params).locale;
  const locale = isLocale(requested) ? requested : routing.defaultLocale;
  const { error } = await searchParams;
  const t = await getTranslations("MockMailbox");
  return (
    <main className="mx-auto flex max-w-2xl flex-col gap-6 px-4 py-12">
      <h1 className="font-semibold text-2xl tracking-tight">{t("title")}</h1>
      <p className="text-muted-foreground">{t("intro")}</p>
      {view.kind === "open" ? (
        <MockMailboxList locale={locale} emails={view.emails} />
      ) : (
        <MockMailboxUnlockForm locale={locale} failed={error === "invalid"} />
      )}
    </main>
  );
}
