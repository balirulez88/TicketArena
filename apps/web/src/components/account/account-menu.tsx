"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { Button, buttonVariants } from "@/components/ui/button";
import { Link } from "@/i18n/navigation";
import { useTRPC } from "@/trpc/react";
import { useForgetPreviousPrincipal } from "./auth-change";

/**
 * The header's account corner: sign-in and registration for a guest, the signed-in user's email,
 * a link to their password and sessions, and sign-out otherwise. The principal comes from `session.whoami`, the server's one answer to
 * who this browser is; the `ta_auth` cookie is httpOnly, so the browser cannot read it itself.
 */
export function AccountMenu() {
  const trpc = useTRPC();
  const forgetPreviousPrincipal = useForgetPreviousPrincipal();
  const t = useTranslations("Account");
  const whoami = useQuery(trpc.session.whoami.queryOptions());
  const signOut = useMutation(
    trpc.account.signOut.mutationOptions({
      // Everything cached was read as this user; a guest must not see it.
      onSuccess: forgetPreviousPrincipal,
    }),
  );

  const principal = whoami.data;
  return (
    <nav aria-label={t("nav")} className="flex items-center gap-2">
      {principal === undefined ? null : principal.kind === "user" ? (
        <>
          <span className="max-w-48 truncate text-muted-foreground text-sm" title={principal.email}>
            {principal.email}
          </span>
          <Link
            href="/account/security"
            className={buttonVariants({ variant: "ghost", size: "sm" })}
          >
            {t("security")}
          </Link>
          <Button
            variant="ghost"
            size="sm"
            disabled={signOut.isPending}
            onClick={() => signOut.mutate()}
          >
            {t("signOut")}
          </Button>
        </>
      ) : (
        <>
          <Link href="/sign-in" className={buttonVariants({ variant: "ghost", size: "sm" })}>
            {t("signIn")}
          </Link>
          <Link href="/register" className={buttonVariants({ variant: "outline", size: "sm" })}>
            {t("register")}
          </Link>
        </>
      )}
    </nav>
  );
}
