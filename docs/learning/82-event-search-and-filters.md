# 82: Eseménykeresés és szűrők

[Vissza a jegyzetekhez](index.md)

Ticket: `issues/82-event-search-and-filters.md`, commit: még nincs, ADR: [0031](../adr/0031-utc-storage-venue-local-time.md) (helyi dátum), [0030](../adr/0030-catalog-read-through-cache.md) (cache), [0005](../adr/0005-postgres-seat-state-row-locks.md) (a szék állapotát a Postgres dönti el), spec: `docs/specs/accounts-orders-and-event-search.md`.

## Probléma

A látogató név, kategória, város és dátum szerint akar keresni, és a találatokat linkben meg akarja osztani. A rendszer oldalán a lista nem tölthet be minden eseményt egyszerre, a "szabad" jelentése pedig nem triviális: egy lejárt hold-os szék is szabad. A szűrés ráadásul a venue helyi napjához igazodik, nem az UTC naphoz.

## Döntés

1. **Keyset (cursor) lapozás `(startsAt, id)` szerint.** A keyset paging azt jelenti, hogy a következő lap "az utolsó sor után" következő sorokat kéri (`WHERE (startsAt, id) > (...)`), nem `OFFSET`-et használ. Az `id` kell, mert több esemény kezdődhet ugyanakkor, és csak az dönt köztük. A `searchEvents` (`apps/web/src/server/routers/event-search.ts`) 21 sort kér, a 21. csak azt jelzi, van-e következő lap, számolás nélkül. A cursor átlátszatlan (base64url JSON, `event-cursor.ts`), a séma elutasítja, amit nem ez az API adott, és a hiba a `cursor` mezőt nevezi meg.
2. **Minden érték bound parameter.** A SQL szövegében csak a modul saját töredékei vannak, a felhasználó értéke `$n` paraméterként utazik. A `q` és a `city` mindkét oldalon `lower(unaccent(...))`, ezért a `szinhaz` megtalálja a "Színház"-at (a `20261213100000_unaccent_extension` migráció hozza létre az extensiont).
3. **Venue-helyi dátum.** A `from`/`to` az `(e."startsAt" AT TIME ZONE v."timeZone")::date` kifejezéshez hasonlít (ADR 0031), ezért a helyi éjfél utáni esemény abba a napba esik, amelyik a helyszínen van.
4. **"Szabad" = `AVAILABLE`, vagy `HELD` lejárt holddal.** Ez ugyanaz a lusta lejárati szabály, mint a bookingban. Csak tanács: a tényleges döntést hold-kor a Postgres hozza (ADR 0005).
5. **Csak a szűretlen első lap cache-elt** (`isFiltered` az `events.ts`-ben). A kulcs `catalog:v3:events` lett, így a régi alakú bejegyzés sosem szolgálódik ki. A szűrők az URL query stringjében élnek (`events-list.tsx`, `replaceState`), ezért a megosztott link ugyanazt mutatja. Ha az URL ugyanazon az oldalon változik (a fejléc Events linkje, vissza és előre), a komponens nem mountol újra, ezért renderkor alkalmazza az új queryt. A cache-elt első lap sem mutat már elkezdődött eseményt: az ilyen tárolt lapot a cache nem szolgálja ki, hanem újratölti, így a lap teljes marad.

## Alternatívák

| Alternatíva                        | Előny                         | Hátrány                                                                                              | Miért nem itt                                                      |
| ---------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `OFFSET`/`LIMIT` lapozás           | Egyszerű, ugrálható oldalszám | Lassú mély lapoknál; lapozás közben beszúrt sor miatt duplikált vagy kimaradó elem (általános tudás) | Pontosan egyszer kell minden esemény, azonos `startsAt` mellett is |
| `ILIKE` / JS-oldali szűrés         | Nem kell extension            | Ékezetet nem kezel; mindent be kell tölteni                                                          | A `szinhaz` találatot ad                                           |
| Dátum UTC-ben                      | Egyszerűbb SQL                | Helyi éjfél körül rossz nap                                                                          | ADR 0031: a helyszín napja számít                                  |
| Minden szűrő kombináció cache-elve | Gyorsabb                      | Kulcsrobbanás, nehéz érvényesíteni                                                                   | A főoldal a szűretlen első lapot kéri; a többi Postgres            |

A `OFFSET` és `ILIKE` sorok általános megfontolások, nem itt mértük.

## Fogalmak

- **Keyset paging:** a lap határát egy rendezési kulcs értéke adja, nem a sor sorszáma.
- **Opaque cursor:** a kliens nem értelmezi, így az alakja API-változás nélkül módosítható.
- **`unaccent`:** Postgres extension, amely az ékezeteket elhagyja az összehasonlítás előtt.
- **Bound parameter:** az érték külön utazik a SQL szövegtől, ezért nem lehet SQL injection.
- **Lazy expiry:** a lejárt hold székét az olvasó szabadnak tekinti, nem kell hozzá takarító.

## Mi romolhat el

- **Duplikált vagy kimaradó esemény lapozáskor:** az `events-search.test.ts` "pages of 20 return every event exactly once in (startsAt, id) order" tesztje azonos `startsAt` mellett is ellenőriz, a "a filtered list pages with its filter" pedig szűrővel.
- **Rossz nap éjfél körül:** "an event just after local midnight is in that local day's range, not its UTC day's".
- **Rossz "szabad" jelentés:** "keeps an expired hold's seat as free, drops sold-out, in-checkout and live-held events".
- **Ékezet- és kisbetű-érzékenység:** "q matches event and venue names regardless of accents" és "...regardless of case".
- **Hamis cursor:** a lapozós "a cursor that is %s is BAD_REQUEST naming cursor" teszt (`events-search.test.ts`) `BAD_REQUEST`-et vár a `cursor` mezővel.
- **Szűrt válasz a cache-ben:** a `catalog.test.ts` "only the unfiltered first page is cached" tesztje.
- **URL és szűrők eltérése:** az `events.test.tsx` visszaállítja a szűrőket az URL-ből, figyelmen kívül hagyja az érvénytelen értékeket, és a keresés frissíti az URL-t.

## Interjúkérdések

1. **Miért keyset és nem offset lapozás?** Az offset lapozás közben beszúrt vagy törölt sornál eltolódik, mély lapnál pedig a Postgres a kihagyott sorokat is végigolvassa. A keyset a `(startsAt, id)` után folytatja, ezért stabil. Itt az `id` a döntetlen feloldó.
2. **Miért kell az `id` a cursorba?** Több esemény kezdődhet ugyanabban a pillanatban. Csak `startsAt`-tal a lap határán álló azonos kezdésű események kimaradnának vagy megismétlődnének.
3. **Hogyan védekezel SQL injection ellen, ha nyers SQL-t építesz?** A szövegbe csak fix töredékek kerülnek, minden felhasználói érték `$n` paraméter (`bind`). A `q`-t a Postgres `unaccent` kezeli, nem a kód.
4. **Miért csak az első lap cache-elt?** Az a közös, amit a főoldal és a legtöbb látogató kér. A szűrt és későbbi lapok kulcsai szétszórnának, és invalidálás nélkül (ADR 0030) csak a TTL védi a régi adatot.
5. **Miért tanács csupán az `availableOnly`?** A lista egy pillanatkép, a következő pillanatban elfogyhat a szék. A foglalást hold-kor a Postgres sorzárai döntik el (ADR 0005), ezért a szűrő sosem garantál.
