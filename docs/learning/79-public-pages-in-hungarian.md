# 79: A publikus oldalak magyarul

[Vissza a jegyzetek indexéhez](index.md)

Ticket: `issues/79-public-pages-in-hungarian.md`. Commit: még nincs. Kapcsolódó: [ADR 0029](../adr/0029-locale-prefixed-routes-with-next-intl.md), `docs/architecture/languages.md`.

## Probléma

A `/hu` alatt a látogató a 78-as ticket után már magyar URL-t kapott, de angol szöveget, angol dátumot és `€99.00` típusú árat látott. A rendszer oldaláról a szöveg és a formátum is a nyelvtől függ, az `/en` oldalaknak viszont pontosan úgy kell kinézniük, mint eddig.

## Döntés

1. **Minden szöveg üzenetfájlban** (`messages/en.json`, `messages/hu.json`), névtér szerint. A komponensek `useTranslations`-t használnak, a hibák, üres és betöltő állapotok is a fájlból jönnek.
2. **Formázás közvetlenül `Intl`-lel** (`lib/format.ts`). A komponens `useLocale()`-lal olvassa a nyelvet, és átadja a `formatDateTime` és `formatPrice` függvénynek. A next-intl `useFormatter`-ét nem használjuk, mert az beállított időzónát vár, az oldalak viszont a látogató böngészőjének zónájában mutatnak időt, ahogy eddig. Az `/en` így nem változik.
3. **Nincs pénzváltás.** Az összeg és a pénznem az eseményé, csak az írásmód változik: `HUF` magyarul `1 250 000 Ft`, az `EUR` magyarul `99,00 EUR` (`format.test.ts`).
4. **Teszt a nyers fájlokon** (`app/[locale]/translations.test.ts`): kulcsegyezés, nincs angolul maradt szöveg (kivéve a márkanevet és a nyelvneveket), és ugyanazok az ICU argumentumok és tagek.

A hangnem tegező (például "Állj sorba… foglald le a helyeidet", `hu.json`).

## Alternatívák

| Alternatíva                               | Előny                          | Hátrány                                         | Miért nem itt                 |
| ----------------------------------------- | ------------------------------ | ----------------------------------------------- | ----------------------------- |
| `useFormatter` (next-intl)                | Egységes API                   | Időzónát kér, `/en` időpontja elmozdulhatna     | A böngésző zónája marad       |
| Teszt a `messagesFor("hu")` kimenetén     | Valódi renderelt szöveg        | Hiányt angollal tölti ki, soha nem bukhat       | Nyers fájlt kell nézni        |
| Árfolyamváltás forintra                   | A magyar látogató forintot lát | Árfolyam, kerekítés, jogi kérdés                | A nyelv nem pénznem           |
| Csak a szövegek fordítása, formátum marad | Kevesebb munka                 | Vegyes oldal (magyar mondat, `Feb 1, 11:00 AM`) | A ticket a formátumot is kéri |

## Fogalmak

- **ICU üzenet**: a szövegben `{count, plural, ...}` és `<time>{date}</time>` jelölés van. A fordításnak ugyanazokat az argumentumokat kell megtartania.
- **Locale**: nyelv és régió formátumszabályai (tizedesvessző, dátum sorrend, 24 órás óra).
- **Fallback üzenet**: a `messagesFor` az angolt a `hu` alá olvasztja, hiányzó kulcsnál angol szöveg jelenik meg hibaoldal helyett.

## Mi romolhat el

- **Hiányzó vagy felesleges kulcs**: "has every key the English file has, and no other".
- **Lefordítatlan szöveg**: "translates every text except the brand and the language names". Ez a `messagesFor` fallback miatt a rendereléssel nem lenne észrevehető.
- **Elrontott argumentum** (`{count}` elveszik): "passes each text the same arguments and markup".
- **Angol marad a képernyőn**: a komponenstesztek `englishOnScreen()` segédje kigyűjti azokat az angol szövegeket, amelyeknek nincs magyar párjuk, és üres listát vár (`events.test.tsx`, `queue-and-hold.test.tsx`, `checkout-and-order.test.tsx`). A segéd három fájlba másolva él, ez ismert ismétlés.
- **Rossz formátum**: a `format.test.ts` rögzít egy angol és egy magyar példát (`Feb 1, 2027, 11:00 AM` és `2027. febr. 1. 11:00`, rögzített `Europe/Budapest` zónával, hogy bármely gépen átmenjen).
- **Elfelejtett locale**: a `format.ts` alapértéke `"en"`, ezért ha egy hívás nem kap nyelvet, csendben angol formátum jelenik meg, nem hiba. Ez szándékos (az admin oldalak angolok), de a hiányt csak a komponenstesztek fogják meg.
- **E2E**: a `home.spec.ts` a `/hu` kezdőlapot és egy eseményoldalt magyar szövegre nézi.

## Interjúkérdések

1. **Miért nem `useFormatter`?** Időzónát kér, mi pedig a látogató zónájában mutatunk időt. `Intl.DateTimeFormat` időzóna nélkül a környezetét használja, így az `/en` nem változik.
2. **Miért kell teszt a nyers fájlokra?** A `messagesFor("hu")` a hiányt angollal tölti ki, így az ellenőrzés sosem bukna. A nyers fájl összehasonlítása találja meg a hiányt.
3. **Átváltjuk az árat forintra?** Nem. A `99,00 EUR` ugyanaz az összeg, csak magyarul írva. Az árfolyam üzleti döntés, nem lokalizáció.
4. **Mi a kockázata az `"en"` alapértéknek?** Egy elfelejtett paraméter nem dob hibát, csak angol formátumot mutat. Cserébe az admin oldalaknak nem kell nyelvet átadni.
5. **Hogyan adunk hozzá új szöveget?** Kulcs az `en.json`-ba (típusozza a hívást), ugyanaz a kulcs a `hu.json`-ba, és a teszt addig bukik, amíg ez meg nem történik (`languages.md`).
