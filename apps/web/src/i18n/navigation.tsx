import NextLink from "next/link";
import { useLocale } from "next-intl";
import type { ComponentProps } from "react";
import type { Locale } from "./routing";

/** `href` (a public path without a locale, e.g. `/events`) under `locale`'s prefix. */
export function localizedPath(href: string, locale: Locale): string {
  return `/${locale}${href === "/" ? "" : href}`;
}

/**
 * A link between public pages: `href` is written without a locale and opens under the current
 * page's one, so a visitor stays in the language they chose.
 */
export function Link({
  href,
  ...props
}: Omit<ComponentProps<typeof NextLink>, "href"> & { readonly href: string }) {
  const locale = useLocale();
  return <NextLink href={localizedPath(href, locale)} {...props} />;
}
