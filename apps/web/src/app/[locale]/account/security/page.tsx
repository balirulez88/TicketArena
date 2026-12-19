import { getTranslations } from "next-intl/server";
import { AccountSecurity } from "@/components/account/password-forms";

/** A signed-in user's password change and sign-out everywhere. */
export default async function AccountSecurityRoute() {
  const t = await getTranslations("AccountSecurity");
  return (
    <main className="mx-auto flex max-w-md flex-col gap-6 px-4 py-12">
      <h1 className="font-semibold text-2xl tracking-tight">{t("title")}</h1>
      <AccountSecurity />
    </main>
  );
}
