import en from "../../messages/en.json";
import hu from "../../messages/hu.json";
import type { Locale } from "./routing";

export type Messages = typeof en;

type Tree = { readonly [key: string]: string | Tree };

/**
 * `base` with every text `translation` has replaced. A key the translation lacks keeps the base
 * text, so a half-translated locale shows English in its gaps instead of failing the page.
 */
export function mergeMessages(base: Tree, translation: Tree): Tree {
  const merged: Record<string, string | Tree> = { ...base };
  for (const [key, value] of Object.entries(translation)) {
    const current = merged[key];
    merged[key] =
      typeof value === "string" || current === undefined || typeof current === "string"
        ? value
        : mergeMessages(current, value);
  }
  return merged;
}

const translations: Record<Locale, Tree> = { en, hu };

/** The messages a page in `locale` renders with: English, overlaid with the locale's own texts. */
export function messagesFor(locale: Locale): Messages {
  if (locale === "en") {
    return en;
  }
  // English is the complete set (messages.test.ts), so the merge has every key `Messages` names.
  return mergeMessages(en, translations[locale]) as Messages;
}
