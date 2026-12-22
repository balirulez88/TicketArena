import { getTranslations } from "next-intl/server";
import { SignInForm } from "@/components/account/account-forms";
import { Link } from "@/i18n/navigation";

export default async function SignInRoute() {
  const t = await getTranslations("Account");
  return (
    <main className="mx-auto flex max-w-md flex-col gap-6 px-4 py-12">
      <h1 className="font-semibold text-2xl tracking-tight">{t("signInTitle")}</h1>
      <SignInForm />
      <Link href="/forgot-password" className="text-sm underline-offset-4 hover:underline">
        {t("forgotPassword")}
      </Link>
      <p className="text-muted-foreground text-sm">
        {t("noAccount")}{" "}
        <Link href="/register" className="text-foreground underline-offset-4 hover:underline">
          {t("register")}
        </Link>
      </p>
    </main>
  );
}
