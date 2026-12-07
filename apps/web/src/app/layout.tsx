import type { Metadata } from "next";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages, getTranslations } from "next-intl/server";
import type { ReactNode } from "react";
import { SiteShell } from "@/components/site/site-shell";
import { TRPCReactProvider } from "@/trpc/react";
import "./globals.css";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Metadata");
  return { title: t("title"), description: t("description") };
}

/**
 * The one root layout, shared by the public pages (`[locale]`) and the admin pages, which are
 * outside the locale routing. It has no locale segment of its own: the locale is the one the proxy
 * named for the request, English for the admin pages (see `i18n/request.ts`).
 */
export default async function RootLayout({ children }: { readonly children: ReactNode }) {
  const locale = await getLocale();
  return (
    // next-themes sets the theme class on <html> before React hydrates, so the server's markup
    // cannot know it; the warning is suppressed for this element only, not its children.
    <html lang={locale} suppressHydrationWarning>
      <body className="min-h-dvh">
        <NextIntlClientProvider locale={locale} messages={await getMessages()}>
          <TRPCReactProvider>
            <SiteShell>{children}</SiteShell>
          </TRPCReactProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
