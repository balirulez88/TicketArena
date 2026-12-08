import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { messagesFor } from "./messages";
import type { Locale } from "./routing";

/** The messages provider the app renders around every page, for component tests. */
export function TestIntlProvider({
  locale = "en",
  children,
}: {
  readonly locale?: Locale;
  readonly children: ReactNode;
}) {
  return (
    <NextIntlClientProvider locale={locale} messages={messagesFor(locale)}>
      {children}
    </NextIntlClientProvider>
  );
}
