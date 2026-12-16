import { getTranslations } from "next-intl/server";
import { ConfirmEmail } from "@/components/account/email-confirmation";

/**
 * Where a confirmation link leads (`/<locale>/confirm-email?token=...`). The token is redeemed by
 * the page in the browser, not while rendering on the server, so a mail scanner that only fetches
 * the URL does not spend it.
 */
export default async function ConfirmEmailRoute({
  searchParams,
}: {
  readonly searchParams: Promise<{ token?: string | string[] }>;
}) {
  const { token } = await searchParams;
  const t = await getTranslations("EmailConfirmation");
  return (
    <main className="mx-auto flex max-w-md flex-col gap-6 px-4 py-12">
      <h1 className="font-semibold text-2xl tracking-tight">{t("title")}</h1>
      <ConfirmEmail token={typeof token === "string" ? token : ""} />
    </main>
  );
}
