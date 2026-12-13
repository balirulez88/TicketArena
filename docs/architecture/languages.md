# Languages

[← Architecture](index.md)

Decision: [ADR 0029](../adr/0029-locale-prefixed-routes-with-next-intl.md).
Code: `apps/web/src/i18n/` (locales, routing, request config, `Link`), `apps/web/messages/`
(message files), `apps/web/src/proxy.ts` (where the routing runs), `apps/web/src/app/[locale]/`
(the public pages), `apps/web/src/components/site/language-switch.tsx`.

Built so far: the public pages under `/en/...` and `/hu/...`, the redirect of unprefixed paths to
English, the language switch, and every text of the public pages in English (`messages/en.json`)
and Hungarian (`messages/hu.json`): the header and footer, the home page, the events list, the event
page with its seat map, waiting room, hold, checkout and order states, and their loading, empty and
error messages. Dates, times and prices are formatted for the page's locale.

## Routing

| Request                                             | Answer                                              |
| --------------------------------------------------- | --------------------------------------------------- |
| `/en/...`, `/hu/...`                                | the page, rendered in that locale                   |
| `/`, `/events`, `/events/<id>`, `/orders/<id>`, ... | 307 to the same path and query under `/en`          |
| `/de/events` (unknown prefix)                       | 307 to `/en/de/events`, which is the not-found page |
| `/api/...`, `/admin/...`, `/_next/...`, file paths  | unchanged: no redirect, no locale, English          |

English is the default whatever the browser's `Accept-Language`, and no locale cookie is set: the
URL alone names the language. `routeLocale` (`i18n/locale-routing.ts`) makes this decision as a
pure function of the URL.

## How it joins the proxy

`proxy.ts` is the app's only entry point and runs three steps in order:

1. **Admin guard:** an `/admin` page without a valid admin cookie redirects to `/admin/login`.
2. **Guest session:** a missing or invalid `ta_session` is replaced by a new one, forwarded on the
   downstream request and set on the response (a redirect included, so the browser keeps it).
3. **Locale routing:** `routeLocale` either redirects, or sends the request on. For a public page
   it sets the request header `x-ticketarena-locale` to the page's locale. A value the client sent
   in it, or in next-intl's own `X-NEXT-INTL-LOCALE`, is always dropped, on every path.

The root layout (`app/layout.tsx`) is shared by the public and the admin pages and has no locale
segment, so it reads the locale through next-intl's `getLocale()`: `i18n/request.ts` takes the
proxy's header alone (`renderLocale`), and English without it (the admin pages). It does not read
next-intl's `requestLocale`: outside the `[locale]` segment that falls back to a header the client
can send. The layout sets `<html lang>` from it and passes the locale's messages to
`NextIntlClientProvider`. `app/[locale]/layout.tsx` answers an unknown locale with the not-found
page and records the segment's locale for the render (`setRequestLocale`).

## Message files

- `apps/web/messages/en.json` is the complete set, one namespace per area (`Site`, `Home`,
  `Events`, `EventPage`, `Queue`, `SeatMap`, `Hold`, `Checkout`, `Order`, `Theme`,
  `LanguageSwitch`, `ApiStatus`, `Metadata`). Its shape types every `useTranslations` and
  `getTranslations` call (`i18n/global.d.ts`): a key missing from `en` fails typecheck.
- `messages/<locale>.json` holds that locale's texts; `messagesFor` merges it over English, so a
  key it lacks would show the English text instead of failing the page. It may not add keys English
  lacks (`i18n/messages.test.ts`).
- `messages/hu.json` is complete: `app/[locale]/translations.test.ts` fails when a key is missing
  from either file, when a text is left in English (only the brand and the language names read the
  same in both), and when a translation drops or renames an ICU argument or tag.
- Messages use ICU syntax: plurals (`{count, plural, one {# seat} other {# seats}}`), and rich
  text for markup inside a sentence (`<time>{date}</time>`, rendered with `t.rich`).
- The admin pages are not translated and keep their texts in the components.

## Dates, times and prices

`formatDateTime(date, locale)` and `formatPrice(priceMinor, currency, locale)` (`lib/format.ts`)
format with the page's locale, which a component reads with `useLocale()`. The amount and the
currency are the event's own; only how they read changes:

| Value            | `en`                    | `hu`                   |
| ---------------- | ----------------------- | ---------------------- |
| a date and time  | `Feb 1, 2027, 11:00 AM` | `2027. febr. 1. 11:00` |
| 99.00 in EUR     | `€99.00`                | `99,00 EUR`            |
| 1 250 000 in HUF | `HUF 1,250,000`         | `1 250 000 Ft`         |

An event's start is different: `formatEventStart(startsAt, locale, timeZone)` formats it in the
**venue's** time zone with the zone's abbreviation, never the server's or the browser's
([ADR 0031](../adr/0031-utc-storage-venue-local-time.md)); `EventStart` shows it on the event card
and the event page as `Events.startsAt` ("Starts …" / "Kezdés: …"). The same instant
(2027-03-15 19:00 UTC):

| Venue zone        | `en`                          | `hu`                        |
| ----------------- | ----------------------------- | --------------------------- |
| `Europe/Budapest` | `Mar 15, 2027, 8:00 PM GMT+1` | `2027. márc. 15. 20:00 CET` |
| `Europe/London`   | `Mar 15, 2027, 7:00 PM GMT`   | `2027. márc. 15. 19:00 GMT` |

Other moments (on-sale, queue opening, payment deadline) stay in the visitor's zone.

They call `Intl` directly rather than next-intl's `useFormatter`: the latter needs a configured time
zone, and the pages show times in the visitor's own zone (the browser's), as before. The locale
defaults to English, which the admin pages use.

## How to add a text

1. Add the key and its English text to `messages/en.json`, in the namespace of its area. The key
   is then typed for `useTranslations` / `getTranslations`.
2. Add the same key to every other message file (`messages/hu.json`) with its translation, keeping
   the ICU arguments (`{count}`) and tags (`<time>`) of the English text.
3. Render it with `t("key")` (or `t.rich` for markup) in the component; never write user-facing
   text into a public component. A date, time or price goes through `lib/format.ts` with
   `useLocale()`, never into the message as a preformatted English string.

`app/[locale]/translations.test.ts` fails until step 2 is done.

## How to add a language

1. Add its code to `routing.locales` (`i18n/routing.ts`); the proxy then routes its prefix and the
   language switch offers it.
2. Create `messages/<code>.json` with every key of `en.json`, and add it to `translations` in
   `i18n/messages.ts`.
3. Add the language's own name under `LanguageSwitch` in every message file.
4. Extend `app/[locale]/translations.test.ts` to check the new file as it checks `hu.json`, and
   update the locale list in `i18n/messages.test.ts`.

## Links and the language switch

- Links between public pages use `Link` from `@/i18n/navigation` with an unprefixed `href`
  (`/events`, `/orders/<id>`): it adds the current page's locale, so a visitor stays in their
  language. The header, the event cards, "All events", the back links and the checkout's order link
  all use it.
- The header's language switch (a "Language" navigation) links to the page the visitor is on with
  the locale swapped, so the same event or order opens. It is a plain `<a>`: the locale lives in
  the root layout, which a client-side navigation would keep. Outside the locale routing (the
  admin pages) it is not shown.
