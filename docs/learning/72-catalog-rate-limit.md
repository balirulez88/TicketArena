# 72: Catalog rate limit

[Vissza a jegyzetek indexéhez](index.md)

Ticket: `issues/72-catalog-rate-limit.md`. Commit: még nincs (a `devflow/run-*` ág working tree-je). Spec: `docs/specs/catalog-rate-limit.md`. ADR: nincs új; a meglévő Upstash REST limiter mintáját követi ([ADR 0025](../adr/0025-node-redis-over-tls-for-the-queue.md)).

## Probléma

A publikus `events.list`, `events.get` és `seats.map` lekérdezés minden hívásnál Postgrest olvas, és nem volt limitje. Egyetlen kliens korlátlanul küldhette őket, és lassíthatta a többi vevőt. Ha egy vevő seat map frissítését elutasítjuk, nem szabad eltűnnie a legutóbbi székkiosztásnak és a holdnak.

## Döntés

1. **Egy `catalogProcedure` a három lekérdezésen** (`apps/web/src/server/trpc.ts`). Middleware, amely az input-validáció és az adatbázis előtt számol: a tiltott lekérdezés egyiket sem költi el. Túllépésnél `TOO_MANY_REQUESTS`, és az error formatter (`domain-error-data.ts`) a `CatalogRateLimitedError` `retryAfterMs` értékét a kliens felé adja. Nincs `Retry-After` fejléc, mert egy batch-elt HTTP válasznak egy fejlécsora van, több lekérdezésre (spec).
2. **Atomi ablakszámláló** (`upstash-metrics.ts`, `COUNT_IN_WINDOW`). Egy Lua script `INCR`-el számol, és az első híváskor `PEXPIRE`-rel állítja az ablakot, a maradék időt `PTTL`-ből adja vissza. Egy lépésben fut, így egy összeomlás nem hagyhat örökre számoló, lejárat nélküli kulcsot. Az állapot a közös Upstashban él, ezért a limit több szerverpéldányon át is egy (600 lekérdezés / 60 mp / cím).
3. **Fail open, megbízható cím nélkül nincs számolás** (`catalog-rate-limit.ts`). A klienscím csak az `x-vercel-forwarded-for` fejlécből jön, és csak ha `VERCEL=1` (`parsePlatformEnv`). Máshol a kliens maga írhatná a fejlécet, és így választhatná meg, kinek a limitjét használja el. Megbízható cím nélkül a lekérdezés számolás és naplózás nélkül átmegy. Hibás konfigurációnál, illetve leállt, néma vagy hibás Redisnél is átmegy, de csak ezeket a hibákat naplózzuk (a Redis hibaszövegében a címet `<address>`-re cserélve), és a várakozás 1 mp-ben korlátos.

## Alternatívák

| Alternatíva                  | Előny                          | Hátrány                                                                     | Miért nem itt                                                           |
| ---------------------------- | ------------------------------ | --------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Nincs limit                  | Egyszerű                       | Egy kliens lelassítja az adatbázist mindenkinek                             | Ez a ticket problémája                                                  |
| Process-memóriás számláló    | Nincs hálózati hívás           | Minden példánynak külön számláló, a tényleges limit a példányok számával nő | Az AC szerint a példányokon át közös limit kell                         |
| `x-forwarded-for` használata | Bárhol működik                 | A kliens hamisíthatja, így mást büntethet vagy kikerülheti a limitet        | Csak a Vercel saját fejléce és csak Vercelen megbízható                 |
| Fail closed Redis hibánál    | A védelem nem tűnik el hibánál | A katalógus a limiter miatt is leállhat                                     | A spec kimondja: a limiter nem lehet kiesés oka (az admin limiter zárt) |
| Csúszó ablak                 | Nincs határ-burst              | Bonyolultabb                                                                | Fix ablak elég: a határnál legfeljebb 1200 lekérdezés (spec)            |

## Fogalmak

- **Rate limiting**: időablakonként korlátozza egy kliens kéréseit.
- **Fixed window**: az ablak az első lekérdezéssel indul, és 60 mp-ig tart; a határ körül rövid ideig kétszeres lehet a forgalom.
- **Atomic script**: a Redis egyetlen, megszakíthatatlan lépésben futtatja, így két lépés között nem maradhat félállapot.
- **Fail open**: a védelem hibájakor engedünk (ellentéte a fail closed).
- **Trusted proxy header**: a kliens címe csak olyan fejlécből vehető, amelyet a kliens nem tud felülírni.

## Mi mehet félre

| Hibamód                                                                      | Teszt                                                                                                                      |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| A három lekérdezés külön számlálón fut, vagy példányonként                   | `catalog-rate-limit.test.ts`: "share one limit per address across instances"                                               |
| A kliens nem tudja, mikor próbálkozhat újra                                  | "a refusal says how long to wait, and after that time queries pass again"                                                  |
| Éles limit nem 600 / 60 mp                                                   | "production allows 600 queries per 60 s"                                                                                   |
| A batch egy lekérdezésnek számít                                             | "a batched request counts once per query in it"                                                                            |
| A tiltott lekérdezés mégis eléri az adatbázist                               | "a refused query never uses the database"                                                                                  |
| Hamisított fejléc vagy nem cím érték limitet fogyaszt                        | "without a trusted address the query passes uncounted" (nem Vercel, `VERCEL=0`, `x-forwarded-for`, lista, nem IP)          |
| Leállt, néma vagy hibás Redis lefagyasztja a katalógust, vagy kiírja a címet | "when the store fails...": korlátos idő, egy naplósor, nincs benne a cím; "misconfigured, logged once"                     |
| A frissítés elutasítása eltünteti a székeket és a holdot                     | `queue-and-hold.test.tsx`: "a seats.map refresh refused with TOO_MANY_REQUESTS keeps the last seats and the hold controls" |

## Interjúkérdések

1. **Miért middleware, és miért az input előtt?** A `catalogProcedure` minden számolást és elutasítást az input-parse és az adatbázis előtt végez, így egy elárasztó kliens kérései olcsón elbuknak. A három lekérdezés egy közös procedure-t használ, ezért egy közös limit alatt vannak.
2. **Miért nem `x-forwarded-for`?** Azt a kliens írhatja, így hamis címmel kerülhetné ki a limitet, vagy másét használhatná el. Itt csak az `x-vercel-forwarded-for` számít, és csak `VERCEL=1` mellett.
3. **Miért fail open, ha az admin limiter fail closed?** A katalógus nyilvános olvasás: a limiter kiesése nem lehet az oka a leállásának. Az admin műveletek destruktívak, ott a kiesés nagyobb kárt jelentene. Ára: amíg a store nem válaszol, a megbízható címmel érkező minden lekérdezés legfeljebb 1 mp-ig vár, mielőtt átmegy.
4. **Miért egy Lua scriptet használunk két külön parancs (`INCR`, majd `PEXPIRE`) helyett?** Két parancs között az összeomlás lejárat nélküli kulcsot hagyna, amely örökre elutasítaná a klienst. A script atomi, és a `PTTL` a pontos `retryAfterMs`-t is megadja.
5. **Mi a fix ablak gyengesége?** A határ körül egy kliens akár 1200 lekérdezést is küldhet. Ezt a spec tudatosan elfogadja; csúszó ablak (mint a queue admissionnél, ADR 0026) később bevezethető.
