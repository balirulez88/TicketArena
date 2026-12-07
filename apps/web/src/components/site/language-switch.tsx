"use client";

import { usePathname } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { buttonVariants } from "@/components/ui/button";
import { isLocale, routing } from "@/i18n/routing";

/**
 * Links to the page the visitor is on in each other language: the same path with the locale
 * swapped, so the same event or order opens. Pages outside the locale routing (`/admin`) have no
 * other language, so the switch is not shown there.
 *
 * A plain `<a>`, not a client-side navigation: the locale is held by the root layout (`<html lang>`
 * and the messages), which a client-side navigation keeps, so changing it takes a full page load.
 */
export function LanguageSwitch() {
  const t = useTranslations("LanguageSwitch");
  const current = useLocale();
  const pathname = usePathname();
  const [, prefix, ...rest] = (pathname ?? "").split("/");
  if (!isLocale(prefix)) {
    return null;
  }
  const others = routing.locales.filter((locale) => locale !== current);
  return (
    <nav aria-label={t("label")} className="flex items-center">
      {others.map((locale) => (
        <a
          key={locale}
          href={["", locale, ...rest].join("/")}
          hrefLang={locale}
          lang={locale}
          className={buttonVariants({ variant: "ghost", size: "sm" })}
        >
          {t(locale)}
        </a>
      ))}
    </nav>
  );
}
