import { getTranslations } from "next-intl/server";
import { ForgotPasswordForm } from "@/components/account/password-forms";

export default async function ForgotPasswordRoute() {
  const t = await getTranslations("PasswordReset");
  return (
    <main className="mx-auto flex max-w-md flex-col gap-6 px-4 py-12">
      <h1 className="font-semibold text-2xl tracking-tight">{t("forgotTitle")}</h1>
      <ForgotPasswordForm />
    </main>
  );
}
