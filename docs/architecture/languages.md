# Languages

[← Architecture](index.md)

Decision: [ADR 0029](../adr/0029-locale-prefixed-routes-with-next-intl.md).
Code: `apps/web/src/i18n/` (locales, routing, request config, `Link`), `apps/web/messages/`
(message files), `apps/web/src/proxy.ts` (where the routing runs), `apps/web/src/app/[locale]/`
(the public pages), `apps/web/src/components/site/language-switch.tsx`.

Built so far: the public pages under `/en/...` and `/hu/...`, the redirect of unprefixed paths to
English, the language switch, and every text of the public pages in `messages/en.json`. Hungarian
has no texts of its own yet (`messages/hu.json` is empty), so `/hu` pages read in English. Dates and
prices are still formatted in English on every page.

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
   it sets the request header `x-ticketarena-locale` to the page's locale; a value the client sent
   is always dropped.

The root layout (`app/layout.tsx`) is shared by the public and the admin pages and has no locale
segment, so it reads the locale through next-intl's `getLocale()`: `i18n/request.ts` takes the
`[locale]` segment's locale or the proxy's header, and English when there is neither (the admin
pages). The layout sets `<html lang>` from it and passes the locale's messages to
`NextIntlClientProvider`. `app/[locale]/layout.tsx` answers an unknown locale with the not-found
page and records the segment's locale for the render (`setRequestLocale`).

## Message files

- `apps/web/messages/en.json` is the complete set, one namespace per area (`Site`, `Home`,
  `Events`, `EventPage`, `Queue`, `SeatMap`, `Hold`, `Checkout`, `Order`, `Theme`,
  `LanguageSwitch`, `ApiStatus`, `Metadata`). Its shape types every `useTranslations` and
  `getTranslations` call (`i18n/global.d.ts`): a key missing from `en` fails typecheck.
- `messages/<locale>.json` holds that locale's texts; `messagesFor` merges it over English, so a
  key it lacks shows the English text instead of failing the page. It may not add keys English
  lacks (`i18n/messages.test.ts`).
- Messages use ICU syntax: plurals (`{count, plural, one {# seat} other {# seats}}`), and rich
  text for markup inside a sentence (`<time>{date}</time>`, rendered with `t.rich`).
- The admin pages are not translated and keep their texts in the components.

## Links and the language switch

- Links between public pages use `Link` from `@/i18n/navigation` with an unprefixed `href`
  (`/events`, `/orders/<id>`): it adds the current page's locale, so a visitor stays in their
  language. The header, the event cards, "All events", the back links and the checkout's order link
  all use it.
- The header's language switch (a "Language" navigation) links to the page the visitor is on with
  the locale swapped, so the same event or order opens. It is a plain `<a>`: the locale lives in
  the root layout, which a client-side navigation would keep. Outside the locale routing (the
  admin pages) it is not shown.
