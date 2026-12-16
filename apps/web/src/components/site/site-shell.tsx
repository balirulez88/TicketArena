import { Ticket } from "lucide-react";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { AccountMenu } from "@/components/account/account-menu";
import { ConfirmationReminder } from "@/components/account/email-confirmation";
import { ThemeProvider } from "@/components/theme/theme-provider";
import { ThemeSwitch } from "@/components/theme/theme-switch";
import { buttonVariants } from "@/components/ui/button";
import { Link } from "@/i18n/navigation";
import { LanguageSwitch } from "./language-switch";

/**
 * The frame every page shares, rendered once by the root layout: pages render only their own
 * <main>, so the header, footer and theme stay identical across routes.
 */
export function SiteShell({ children }: { readonly children: ReactNode }) {
  return (
    <ThemeProvider>
      <div className="flex min-h-dvh flex-col">
        <SiteHeader />
        <ConfirmationReminder />
        <div className="flex-1">{children}</div>
        <SiteFooter />
      </div>
    </ThemeProvider>
  );
}

function SiteHeader() {
  const t = useTranslations("Site");
  return (
    <header className="border-b bg-background">
      <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-4 px-4">
        <Link
          href="/"
          aria-label={t("homeLabel")}
          className="flex items-center gap-2 font-semibold text-lg tracking-tight"
        >
          <Ticket aria-hidden="true" className="size-5" />
          {t("brand")}
        </Link>
        <div className="flex items-center gap-2">
          <nav aria-label={t("mainNav")} className="flex items-center gap-2">
            <Link href="/events" className={buttonVariants({ variant: "ghost", size: "sm" })}>
              {t("events")}
            </Link>
          </nav>
          <AccountMenu />
          <LanguageSwitch />
          <ThemeSwitch />
        </div>
      </div>
    </header>
  );
}

function SiteFooter() {
  const t = useTranslations("Site");
  return (
    <footer className="border-t">
      <p className="mx-auto max-w-6xl px-4 py-6 text-muted-foreground text-sm">{t("footer")}</p>
    </footer>
  );
}
