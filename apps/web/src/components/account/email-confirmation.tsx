"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Link } from "@/i18n/navigation";
import { isLocale, routing } from "@/i18n/routing";
import { useTRPC } from "@/trpc/react";

/**
 * The confirmation page's work: redeems the link's token once, then says whether the address is
 * confirmed. The token is single-use, so the effect must not run twice (React's development
 * double-invoke would spend it and then report the second call's TOKEN_INVALID).
 */
export function ConfirmEmail({ token }: { readonly token: string }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const t = useTranslations("EmailConfirmation");
  const confirm = useMutation(
    trpc.account.confirmEmail.mutationOptions({
      // The principal now reports the address confirmed; the reminder reads it.
      onSuccess: () => queryClient.invalidateQueries({ queryKey: trpc.session.whoami.queryKey() }),
    }),
  );
  const started = useRef(false);
  const { mutate } = confirm;
  useEffect(() => {
    if (!started.current) {
      started.current = true;
      mutate({ token });
    }
  }, [mutate, token]);

  if (confirm.isSuccess) {
    return (
      <div role="status" className="flex flex-col gap-4">
        <p>{t("confirmed")}</p>
        <Link href="/" className="w-fit text-sm underline-offset-4 hover:underline">
          {t("toHome")}
        </Link>
      </div>
    );
  }
  if (confirm.isError) {
    return (
      <p role="alert" className="text-destructive">
        {confirm.error.data?.domainCode === "TOKEN_INVALID" ? t("tokenInvalid") : t("failed")}
      </p>
    );
  }
  return <p role="status">{t("confirming")}</p>;
}

/**
 * Asks a signed-in user whose address is not confirmed yet to confirm it, with a button for a new
 * link (the server limits it to 1 per minute and 5 per day). Renders nothing for anyone else.
 */
export function ConfirmationReminder() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const t = useTranslations("EmailConfirmation");
  const pageLocale = useLocale();
  const locale = isLocale(pageLocale) ? pageLocale : routing.defaultLocale;
  const whoami = useQuery(trpc.session.whoami.queryOptions());
  const resend = useMutation(
    trpc.account.resendConfirmation.mutationOptions({
      onSuccess: ({ sent }) => {
        if (!sent) {
          // Confirmed meanwhile (perhaps on another device): the reminder no longer applies.
          void queryClient.invalidateQueries({ queryKey: trpc.session.whoami.queryKey() });
        }
      },
    }),
  );

  const principal = whoami.data;
  if (principal?.kind !== "user" || principal.emailVerified) {
    return null;
  }
  return (
    <section aria-label={t("reminderLabel")} className="border-b bg-muted/50 px-4 py-3 text-sm">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-3">
        <p>{t("reminder", { email: principal.email })}</p>
        <Button
          variant="outline"
          size="sm"
          disabled={resend.isPending}
          onClick={() => resend.mutate({ locale })}
        >
          {t("resend")}
        </Button>
        {resend.isSuccess && resend.data.sent ? (
          <p role="status">{t("resent", { email: principal.email })}</p>
        ) : null}
        {resend.isError ? (
          <p role="alert" className="text-destructive">
            {resend.error.data?.domainCode === "RATE_LIMITED" ? t("rateLimited") : t("failed")}
          </p>
        ) : null}
      </div>
    </section>
  );
}
