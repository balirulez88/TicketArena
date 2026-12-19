import { getTranslations } from "next-intl/server";
import { ResetPasswordForm } from "@/components/account/password-forms";

/**
 * Where a reset link leads (`/<locale>/reset-password?token=...`). The token is spent only when
 * the visitor submits a new password, so a mail scanner that only fetches the URL does not use it.
 */
export default async function ResetPasswordRoute({
  searchParams,
}: {
  readonly searchParams: Promise<{ token?: string | string[] }>;
}) {
  const { token } = await searchParams;
  const t = await getTranslations("PasswordReset");
  return (
    <main className="mx-auto flex max-w-md flex-col gap-6 px-4 py-12">
      <h1 className="font-semibold text-2xl tracking-tight">{t("resetTitle")}</h1>
      <ResetPasswordForm token={typeof token === "string" ? token : ""} />
    </main>
  );
}
