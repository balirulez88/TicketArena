# 78: Nyelvi útvonalak next-intl-lel és nyelvváltó

[Vissza a jegyzetek indexéhez](index.md)

Ticket: `issues/78-locale-routing-with-next-intl.md`. Commit: még nincs. ADR: [0029](../adr/0029-locale-prefixed-routes-with-next-intl.md). Architektúra: `docs/architecture/languages.md`.

## Probléma

A látogató magyarul és angolul is el akarta érni a publikus oldalakat, és váltás közben nem akarta elveszíteni az oldalt (ugyanaz az esemény, ugyanaz a rendelés). A rendszer oldaláról: az API (tRPC, seat map stream) és az admin oldalak URL-je fix, és angol marad. A Next.js 16-ban egyetlen `proxy.ts` lehet, az pedig már a vendég sessiont és az admin őrt intézi.

## Döntés

1. **Mindig előtag az URL-ben** (`routing.ts`, `locale-routing.ts`). Minden publikus útvonal `/en/...` vagy `/hu/...`. Előtag nélküli út (`/events`) 307-tel az `/en` alá megy, útvonallal és query-vel, a böngésző `Accept-Language` fejlécétől függetlenül. Az URL egymaga dönti el a nyelvet, ezért egy megosztott link mindenkinek ugyanazt nyitja (teszt: "a browser preferring Hungarian is still sent to English").
2. **Saját `routeLocale` a proxyban, next-intl a szövegeknek** (`proxy.ts`). A függvény tiszta: `outside`, `page` vagy `redirect` az eredménye. A proxy az admin őr és a session után hívja, a nyelvet egy csak általa beállított fejlécben (`x-ticketarena-locale`) adja tovább, a kliens küldte értéket eldobja (teszt: "a locale named by the client is ignored"). A fejlécre azért van szükség, mert a közös root layoutnak (`layout.tsx`) nincs `[locale]` szegmense, de a `<html lang>`-ot ő írja.
3. **Angol a teljes készlet** (`messages.ts`). Az `en.json` típusozza a fordításokat, a `hu.json` fölé van olvasztva az angolnak, így hiányzó kulcsnál angol szöveg jelenik meg, nem hibaoldal (`messages.test.ts`).
4. **Nyelvváltó sima `<a>`** (`language-switch.tsx`): ugyanaz az útvonal, cserélt előtaggal. A locale a root layoutban van, amit kliensoldali navigáció megtartana, ezért teljes oldalbetöltés kell.

## Alternatívák

| Alternatíva                        | Előny                       | Hátrány                                                                       | Miért nem itt                               |
| ---------------------------------- | --------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------- |
| Nyelv cookie-ban, URL változatlan  | Nincs átirányítás           | Az URL nem mondja meg a nyelvét, cache és crawler összekeveri                 | A megosztott link mást nyithatna            |
| next-intl middleware               | Kevesebb saját kód          | A session és admin lépéssel össze kell fésülni, a tesztfuttatóban nem tölt be | Egy prefix-ellenőrzés és redirect kevés kód |
| Előtag nélküli angol (`as-needed`) | A régi URL-ek megmaradnak   | Egy oldalnak két alakja van, rewrite kell                                     | Az angol különleges eset lenne mindenhol    |
| `Accept-Language` felismerés       | Kényelmes első látogatásnál | Ugyanaz az URL többféle nyelven válaszol                                      | A spec az angolt rögzíti alapnak            |

## Fogalmak

- **Proxy (Next.js 16)**: a korábbi middleware utódja, minden kérés előtt fut. Projektenként egy van.
- **`localePrefix: "always"`**: a next-intl kifejezése arra, hogy az alapnyelv is kap előtagot.
- **Request config** (`request.ts`): megmondja a next-intlnek, melyik nyelven és üzenetekkel renderel egy kérés.
- **Dinamikus renderelés**: az oldal minden kérésnél lefut, nem készül el előre.

## Mi romolhat el

- **A kliens hamis nyelvet küld**: a proxy törli a saját fejlécét, mielőtt beállítja. Teszt a fenti. Ismert rés: a next-intl `requestLocale`-ja a kliens által küldhető `X-NEXT-INTL-LOCALE` fejlécre is visszaeshet, de az `isLocale` szűrés miatt csak `en` vagy `hu` lehet az eredmény.
- **Az első látogatás session nélkül marad**: az átirányítás is viszi a sütit ("a redirected first visit already carries the guest session"), a magyar oldalnál pedig a downstream kérés is ("a first visit to a Hungarian page gets its session downstream").
- **Fájl vagy API útvonal nyelvet kap**: `/robots.txt` és `/api`, `/admin` kívül marad ("a file path is not a page...", "an admin ... reaches /admin without a locale prefix").
- **Hiányzó fordítás**: az `mergeMessages` teszt és a "Hungarian has every English key".
- **Ismeretlen előtag**: `/de/x` előbb `/en/de/x`-re megy, aztán 404. Ez szándékos, a proxy tesztelt viselkedése.

## Ismert kompromisszumok

- A root layout a proxy fejlécét olvassa, ezért **minden publikus oldal dinamikus** (ADR 0029, Consequences).
- A nyelvváltás teljes oldalbetöltés, és a linkben csak az útvonal van, **a query elvész**.
- A `next-intl` 4.4.0-ra rögzített (a build-script szabály miatt), TypeScript 5 peer függőséggel, a `use-intl` pedig 4.15.1-re oldódik fel. Ezt a lockfile mutatja, a hatását nem mértük.

## Interjúkérdések

1. **Miért saját routing a next-intl middleware helyett?** A feladat egy prefix-ellenőrzés és egy redirect, amit a session és az admin lépéssel egy `proxy.ts`-ben kell egyesíteni. A next-intl middleware-t ehhez másolgatni kellene a belső fejléceit, és a tesztfuttatóban sem töltődik be.
2. **Miért nem cookie-ban él a nyelv?** Mert akkor ugyanaz az URL két nyelvet adhatna, a megosztott link és a cache összeomlana. Az előtag az URL-be teszi a nyelvet.
3. **Miért dinamikus minden publikus oldal?** A root layout a fejlécből tudja a nyelvet, a `headers()` olvasása pedig dinamikussá tesz. Az ára a gyorsítótár hiánya, az előnye egy közös layout az admin oldalakkal.
4. **Biztonságos-e a locale fejléc?** A proxy törli a kliens értékét, és csak a saját számítását állítja be. A request config `isLocale`-lal szűr, így hamis érték is csak az angolra esik vissza.
5. **Mi történik a `/de/events` kéréssel?** Nem ismert előtag, ezért `/en/de/events`-re megy, és ott a not-found oldal válaszol.
