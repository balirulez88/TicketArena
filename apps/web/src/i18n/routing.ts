/**
 * The locales of the public pages (ADR 0029). Every public URL starts with one of them; English is
 * the one a path without a prefix is sent to, whatever language the browser asks for, so a URL
 * always names its language and a shared link opens the same page for everyone.
 */
export const routing = {
  locales: ["en", "hu"],
  defaultLocale: "en",
} as const;

export type Locale = (typeof routing.locales)[number];

/** Whether a URL segment names one of the locales. Kept free of React, as the proxy runs it. */
export function isLocale(value: string | undefined): value is Locale {
  return routing.locales.some((locale) => locale === value);
}
