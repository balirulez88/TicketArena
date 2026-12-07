import { headers } from "next/headers";
import { getRequestConfig } from "next-intl/server";
import { renderLocale } from "./locale-routing";
import { messagesFor } from "./messages";

/**
 * The locale and messages of one server render. Only the proxy names the locale (`renderLocale`):
 * the root layout, shared with the admin pages, has no `[locale]` segment, and the admin pages
 * render in English.
 */
export default getRequestConfig(async () => {
  const locale = renderLocale(await headers());
  return { locale, messages: messagesFor(locale) };
});
