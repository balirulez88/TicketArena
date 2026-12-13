import { getTranslations } from "next-intl/server";
import { RegisterForm } from "@/components/account/account-forms";
import { Link } from "@/i18n/navigation";

export default async function RegisterRoute() {
  const t = await getTranslations("Account");
  return (
    <main className="mx-auto flex max-w-md flex-col gap-6 px-4 py-12">
      <h1 className="font-semibold text-2xl tracking-tight">{t("registerTitle")}</h1>
      <RegisterForm />
      <p className="text-muted-foreground text-sm">
        {t("haveAccount")}{" "}
        <Link href="/sign-in" className="text-foreground underline-offset-4 hover:underline">
          {t("signIn")}
        </Link>
      </p>
    </main>
  );
}
