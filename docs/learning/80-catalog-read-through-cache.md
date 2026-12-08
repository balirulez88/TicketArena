# 80: Katalógus read-through cache Redisben

[Vissza a jegyzetekhez](index.md)

Ticket: `issues/80-catalog-read-through-cache.md`, commit: még nincs, ADR: [0030](../adr/0030-catalog-read-through-cache.md), spec: `docs/specs/languages-and-catalog-cache.md`.

## Probléma

Az `events.list` és az `events.get` minden kérésnél Postgrest olvas. Egy jegyértékesítési csúcson a katalógus a legtöbbet olvasott és legkevésbé változó adat, mégis ugyanazt az adatbázist terheli, amelynek a foglalási tranzakciókra kellene jutnia. Az eseményeket csak a seed és a load-test fixture módosítja (ADR 0030), ezért egy pár másodperces régiség nem látszik a felhasználónak.

## Döntés

**Read-through cache rövid lejárattal, invalidálás nélkül.** A read-through azt jelenti, hogy a hívó mindig a cache-től kér; ha a cache nem tudja, ő hívja meg az adatbázis-olvasást (`load`), és eltárolja az eredményt. A kód a `apps/web/src/server/catalog-cache.ts`-ben van, a procedure-ök (`routers/events.ts`) a tRPC contexten át érik el (`trpc.ts`: `catalogCache`).

A három döntés, amely számít:

1. **A cache sosem buktat kérést.** Redis-hiba, lassú (korlátos) parancs vagy elutasított parancs (rossz jelszó) esetén `readThrough` a Postgres válaszát adja, és egyszer logol. Hiba után nincs írási kísérlet, így egy hiba egy logsor. Az ismeretlen esemény hibája a `load`-ban dobódik, ezért semmi nem kerül a cache-be.
2. **A lejárat a bejegyzésben utazik.** Az `{ expiresAt, value }` borítékot `superjson` szerializálja (a dátumok dátumok maradnak), és a friss/lejárt döntést az injektált `now()` hozza, nem a Redis órája. Így a teszt nem vár, hanem előreállítja az órát. Más alakú vagy sérült bejegyzés találatlanságnak számít, és felülíródik; hibás válasz sosem kerül tárolásra (a séma `safeParse`-a őrzi).
3. **A cache hiánya nem hiba, a hibás lejárat igen.** `REDIS_URL` nélkül a cache csendben ki van kapcsolva; érvénytelen Redis-beállításnál (`REDIS_URL`, timeoutok) egyszer logol, és a processzre kikapcsolja a cache-t (lusta `buildStore`). Az érvénytelen `CATALOG_CACHE_TTL_MS` viszont konfigurációs hiba, nem üzemzavar: a Next.js `register()` (`apps/web/src/instrumentation.ts`) a szerver indulásakor, a `createCatalogCache` a cache létrehozásakor ellenőrzi (`parseCatalogCacheExpiryEnv`), és az app a változót megnevező hibával leáll. A TTL alapértéke 30 s, és nem titok, ezért beállítások nélkül a build és az indulás is működik.

Ami sosem kerül ide: ülés-, hold-, rendelés- és várószoba-állapot. Az ülés állapotát a Postgres dönti el (ADR 0005).

## Alternatívák

| Alternatíva               | Előny                  | Hátrány                                                                                  | Miért nem itt                                                 |
| ------------------------- | ---------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Nincs cache               | Egyszerű, mindig friss | A csúcson a katalógus terheli a foglalási DB-t                                           | Pont a csúcsterhelés a probléma                               |
| Invalidálás íráskor       | Azonnal friss          | Nincs írási út az appban; a seednek ismernie kellene a kulcsokat                         | Csatolást adna olyan frissességért, amit senki nem vesz észre |
| Folyamaton belüli memória | Nincs hálózati hívás   | Minden serverless példánynak saját másolata van, hideg példány a DB-t éri                | A Redis közös minden példánynak                               |
| HTTP/CDN cache            | Az app elé kerül       | A tRPC lekérdezés session cookie-t visz, és a rate limitnek minden kérést számolnia kell | A spec kizárja                                                |

## Fogalmak

- **Read-through cache:** az olvasási út része; találatnál a tárolt választ adja, különben betölt és tárol.
- **TTL (lejárat):** a tárolt válasz élettartama. Itt az egyetlen frissítési mechanizmus, mert nincs invalidálás.
- **Fail open (degradáció):** a segédrendszer (cache) hibájakor a fő út (Postgres) tovább működik, lassabban.
- **Cache stampede:** lejáratkor sok párhuzamos kérés egyszerre találatlan, és mind az adatbázishoz fordul.
- **Korlátos parancs:** a Redis hívásnak connect és command timeoutja van (`REDIS_*_TIMEOUT_MS`), hogy egy lógó Redis ne akassza meg örökre a kérést.

## Mi romolhat el

- **Második hívás is DB-t ér:** `catalog.test.ts` megszámolja az adatbázis-hívásokat `list` és `get` esetén, és külön kulcsot ellenőriz eseményenként.
- **Lejárat után régi adat:** az injektált órával a teszt a lejárat után a megváltozott katalógust várja.
- **Redis kiesik:** a `catalog.test.ts` outage tesztje a DB-választ és egy logsort vár kérésenként; a `catalog-cache.test.ts` a rossz jelszót is outage-ként kezeli.
- **Ismeretlen esemény cache-be kerül:** `NOT_FOUND` és „nem tárol” teszt; a `load` hibája továbbdobódik.
- **Dátumok stringként jönnek vissza:** a „round trip” teszt az output sémán átengedi a cache-elt választ.
- **Elavult alakú bejegyzés:** „entry of another shape is a miss” teszt.
- **Rossz TTL:** az `instrumentation.test.ts` szerint a `register()` a -5, 0, 1.5 és „soon” értékre a változó nevével dob, alapértékkel és érvényes értékkel elindul; a `catalog-cache.test.ts` szerint a cache létrehozása is dob. Az `env.test.ts` az alapértéket és az olvasást fedi.
- **Rossz vagy hiányzó Redis-beállítás:** hibás `REDIS_URL` esetén egyszeri log és Postgres-olvasás, hiányzó `REDIS_URL` esetén nincs log (külön tesztek).

## Ismert kompromisszumok (nem védett)

- **Nincs stampede-védelem:** ha a kulcs lejár, az egyidejű kérések mind a Postgrest olvassák, mielőtt valamelyik visszaírna. Egy kulcsonkénti lock vagy single-flight megoldaná; itt a katalógus olvasása olcsó, és 30 s-onként egyszer fordul elő.
- **Nincs back-off lógó Redisre:** minden kérés kivárja a korlátos timeoutot, mielőtt a Postgresre esik (ADR 0030 következmények). A katalógus lassabb, nem áll. Egy circuit breaker ezt levágná, de állapotot és hangolást hozna.
- **Érvénytelen TTL leállítja az appot:** egy cache-beállítás hibája miatt az egész app nem indul el, pedig a katalógus a cache nélkül is működne. A ticket és a projekt szabálya (fail fast a határon) ezt választja: a hibás konfiguráció induláskor kiderül, nem csendes lassulásként élesben. A Redis működési hibái ettől függetlenül Postgres-fallbackkal futnak tovább.

## Interjúkérdések

1. **Miért nincs invalidálás?** Nincs írási út az appban, az eseményeket csak a seed és a fixture változtatja, csúcson kívül. A lejárat elég: legfeljebb egy TTL a régiség. Ha az események szerkeszthetővé válnak, az ADR-t felül kell vizsgálni.
2. **Mi történik, ha a Redis leáll?** A kérés a Postgres válaszát kapja, egy warn logsorral; a cache nem buktat kérést. Lógó Redisnél a korlátos timeout erejéig lassabb.
3. **Miért a bejegyzésben van a lejárat, nem csak a Redis TTL-ben?** Az injektált óra miatt tesztelhető várakozás nélkül, és a frissességet a cache órája dönti el; a Redis TTL csak a régi kulcsok takarításához kell.
4. **Mi az a stampede, és miért nem kezeljük?** Lejáratkor sok kérés egyszerre tölt be. Itt a terhelés korlátos és olcsó olvasás, így a lock bonyolultsága nem térülne meg; ezt tudatos kompromisszumként rögzítettük.
5. **Miért Redis és nem folyamat-memória?** Serverless példányok külön memóriát tartanának, így a hideg példány a csúcson is a DB-t érné; a Redis közös, és már van a várószoba miatt.
