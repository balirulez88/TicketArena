# 81: Esemény kezdete, kategória, város és időzóna

[Vissza a jegyzetekhez](index.md)

Ticket: `issues/81-event-dates-categories-cities-time-zones.md`, commit: még nincs, ADR: [0031](../adr/0031-utc-storage-venue-local-time.md) (és [0030](../adr/0030-catalog-read-through-cache.md) a cache kulcsokhoz), spec: `docs/specs/accounts-orders-and-event-search.md`.

## Probléma

Az eseménynek eddig nem volt kezdési ideje, kategóriája, a helyszínnek pedig városa és időzónája. A vásárló viszont azt akarja tudni, mikor nyit a kapu, ott, ahol az előadás van. A szűrés (82. ticket) és a "megkezdődött" tiltás (90. ticket) is a kezdésre épül. Az oldal egy szerveren renderelődik, amelynek az időzónája nem a helyszíné, és a böngészőé sem az.

## Döntés

1. **UTC-ben tárolunk, a helyszín zónájában mutatunk** (ADR 0031). Az `events.startsAt` `timestamptz`, vagyis egy időpillanat. A `venues.timeZone` IANA név (`Europe/Budapest`). A `formatEventStart(startsAt, locale, timeZone)` (`apps/web/src/lib/format.ts`) `Intl.DateTimeFormat`-ot hív `timeZone`-nal és `timeZoneName: "short"`-tal, ezért a szerveren és a böngészőben ugyanaz a szöveg jelenik meg. Az `EventStart` komponens (`event-start.tsx`) használja, az esemény kártya és az eseményoldal is. A `time` elem `dateTime` attribútuma a pillanatot hordozza. A "most"-mal való összehasonlítás mindig pillanattal megy, zónával soha.
2. **A migráció kitölti a meglévő sorokat, aztán eldobja az alapértékeket.** A `20261213000000_event_start_category_venue_city_time_zone/migration.sql` az `events.startsAt`-ot nullable oszlopként adja hozzá, majd `GREATEST(now(), onSaleAt, queueClosesAt) + 30 nap` értékkel tölti ki. A kategória `OTHER`, a venue `Budapest` / `Europe/Budapest`. Utána `SET NOT NULL` és `DROP DEFAULT`, így egy új sornak kötelező megadnia mindent. A régi katalógus nem törik el, és a kezdés a jövőben, az értékesítés után van.
3. **Verziózott cache kulcs.** A `catalog-cache.ts` kulcsai `catalog:v2:events` és `catalog:v2:event:<id>` lettek. A régi alakú, még élő Redis bejegyzés így más kulcson van, és sosem kerül kiszolgálásra a TTL lejártáig sem. Az output séma (`catalog-schemas.ts`) a zónát is ellenőrzi: amit a runtime nem tud formázni, azt elutasítja.

## Alternatívák

| Alternatíva                                  | Előny                     | Hátrány                                                                                                   | Miért nem itt                         |
| -------------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Böngésző zónájában mutatás                   | Nem kell zóna venue-nként | A londoni vásárló egy órával korábbinak látja a budapesti koncertet; a szerver és a hidratált oldal eltér | A cél a helyszín ideje                |
| Helyi falióra-idő (`timestamp` + zóna)       | Természetesen olvasható   | Nyári időszámítás miatt egyes időpontok kétértelműek; minden összehasonlításhoz konvertálni kell          | Az instant egyértelmű                 |
| Fix UTC-eltolás venue-nként                  | Egyszerű                  | Időszámítás-váltáskor hibás                                                                               | Csak az IANA név ismeri a szabályokat |
| Cache invalidálás deploykor a régi kulcsokra | A kulcs nem változik      | Csatolás és törlési lépés, amit el lehet felejteni                                                        | A verzió a kulcsban magától működik   |

Az alternatívák az ADR-ből jönnek; a cache sor általános megfontolás.

## Fogalmak

- **UTC és instant:** egy időpillanat zónától függetlenül. A zóna csak megjelenítéskor számít.
- **IANA időzóna:** névvel azonosított szabályhalmaz (`Europe/Budapest`), amely az időszámítás-váltást is ismeri.
- **`timestamptz`:** Postgres típus, amely pillanatot tárol.
- **Cache kulcs verzió:** a kulcs előtagjában a séma verziója; alakváltáskor a régi bejegyzések elérhetetlenek.
- **Kétlépéses migráció (add, backfill, constrain):** nullable oszlop, kitöltés, majd `NOT NULL`, hogy a meglévő sorokon se bukjon el.

## Mi romolhat el

- **Rossz zónában jelenik meg az idő:** a `format.test.ts` ugyanazt a pillanatot két zónában, `en` és `hu` nyelven is ellenőrzi, a nyári időszámítást és a "New Yorkban késő este, Budapesten már másnap" esetet is.
- **A meglévő sorok megbuktatják a migrációt:** az `event-start-migration.test.ts` a jövőbeli kezdést, a kategóriát, a várost és az érvényes zónát ellenőrzi, valamint azt, hogy új sorhoz kötelező megadni őket.
- **A seed kezdés nélkül marad:** a `seed.test.ts` minden eseményre jövőbeli kezdést és kategóriát, minden venue-ra várost és érvényes zónát vár.
- **Régi alakú válasz marad a cache-ben:** a `catalog-cache.test.ts` a régi kulcsokra tett bejegyzésről azt állítja, hogy sosem szolgálódik ki.

## Interjúkérdések

1. **Miért UTC, és miért nem helyi idő?** A pillanat egyértelmű és összehasonlítható a szerver órájával. A helyi falióra-idő kétértelmű lehet időszámítás-váltáskor. A helyszín zónáját külön oszlop viszi.
2. **Miért az `Intl.DateTimeFormat` és nem a next-intl formázója?** A next-intl egy oldalra egy zónát állít be, nekünk eseményenként más kell (ADR 0031). Ezért `useLocale()` és saját `formatEventStart` van.
3. **Hogyan töltöd ki a kötelező oszlopot meglévő adaton?** Alapértékkel adom hozzá, kitöltöm, majd eldobom az alapértéket (a `startsAt`-nál nullable, kitöltés, `SET NOT NULL`). Az alapértékek helyőrzők; a seed nem frissít meglévő sort, ezért valódi értékekhez adatbázis-reset kell.
4. **Mi történik a cache-ben lévő régi válasszal?** Semmi: az új kód `catalog:v2:` kulcsot olvas, a régi kulcsot nem látja. A régi bejegyzés a TTL-ig vagy a takarításig ott marad.
5. **Mit jelent a dátumszűrő "2027-03-15" a különböző zónákban?** Az ADR szerint a venue zónájában vett naptári napot (`startsAt AT TIME ZONE venues."timeZone"`). Ez a 82. ticketben épül; ide csak a döntés és az adat került be.
