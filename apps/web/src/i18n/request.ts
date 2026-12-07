import { headers } from "next/headers";
import { getRequestConfig } from "next-intl/server";
import { LOCALE_HEADER } from "./locale-routing";
import { messagesFor } from "./messages";
import { isLocale, routing } from "./routing";

/**
 * The locale and messages of one server render: the `[locale]` segment's, or else the one the
 * proxy named for the request (the root layout has no segment to read). Outside the locale routing
 * (`/admin`) there is neither, and those pages render in English.
 */
export default getRequestConfig(async ({ requestLocale }) => {
  const requested = (await requestLocale) ?? (await headers()).get(LOCALE_HEADER) ?? undefined;
  const locale = isLocale(requested) ? requested : routing.defaultLocale;
  return { locale, messages: messagesFor(locale) };
});
