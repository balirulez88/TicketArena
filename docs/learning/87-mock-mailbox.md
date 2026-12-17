# 87: Mock mailbox

[Vissza a jegyzetekhez](index.md)

Ticket: `issues/87-mock-mailbox.md`, commit: még nincs, ADR: nincs új (az identity outbox: [0003](../adr/0003-transactional-outbox.md)), spec: `docs/specs/accounts-orders-and-event-search.md`.

## Probléma

A mock Notification szolgáltatás csak azt jegyzi fel, kinek és melyik sablonnal ment levél, a törzset nem. Fejlesztés és E2E közben viszont kell a megerősítő link, különben a regisztráció végig nem tesztelhető. Ez a nézet működő linkeket ad ki, ezért ha élesben bekapcsolva marad, bárki átvehet fiókokat.

## Döntés

Három döntés számít (kód: `apps/web/src/server/mock-mailbox.ts`, `apps/web/src/server/env.ts`).

1. **Alapból kikapcsolt, élesben tiltott.** Kikapcsolva (`MOCK_MAILBOX_ENABLED` nem `true`) az oldal valódi HTTP 404-et ad, a végpont is 404-et, titokkal vagy cookie-val is; ilyenkor egy ottfelejtett, rövid `MOCK_MAILBOX_SECRET` sem állítja meg az alkalmazást, mert a kulcsot csak bekapcsolt állapotban ellenőrizzük. A `mockMailboxRule` elutasítja a bekapcsolást, ha a `VERCEL_ENV` vagy a `VERCEL` be van állítva (bármilyen értékkel), és a hibaüzenet a `MOCK_MAILBOX_ENABLED` mezőt nevezi meg. A szabályt a `parseServerEnv` és a `parseMockMailboxEnv` is használja; utóbbit az `instrumentation.ts` indításkor hívja. Mivel a függvények csak akkor látják ezeket a Vercel-változókat, ha a projekt beállítása kiteszi őket, a Vercel build is ellenőriz feltétel nélkül: a `vercel.json` `buildCommand`-ja először a `node src/deploy/mock-mailbox-build-check.ts`-t futtatja, amely leállítja a buildet, ha a `MOCK_MAILBOX_ENABLED` nem hiányzik és nem `false`. A `deploy-config.test.ts` rögzíti, hogy a build parancs ezt futtatja, és hogy a repo telepítési fájljai (`vercel.json`, `deploy.yml`, a két `fly.toml`) nem állítják be a `MOCK_MAILBOX` változókat.
2. **Egy kulcsformátum, állandó idejű ellenőrzés, és a cookie nem a titkot tartalmazza.** A kulcs formátuma egyetlen zod séma (`mockMailboxKeySchema`): 32–256 látható ASCII karakter (`!`–`~`), szóköz nélkül. Ezt használja a konfiguráció, a `x-mock-mailbox-key` fejléc és az űrlap is, így amit a konfiguráció elfogad, az változatlanul átmegy a fejlécen (amely levágja a szóközöket, és a legtöbb Unicode karaktert nem viheti) és az űrlapon is; a formátumon kívüli kulcsot a kód összehasonlítás előtt elutasítja. Az egyezést HMAC-ként vizsgálja (`signHex` + `subtle.verify`), így sem a hossz, sem az egyező előtag nem szivárog az időzítésből. Az "unlock" űrlap egy `httpOnly`, `secure`, `sameSite: strict` cookie-t állít be, amelyben a titokkal képzett HMAC van egy fix üzenetről (64 kisbetűs hex karakter, saját sémával), nem maga a titok. A két ellenőrzés különböző üzenet-előtagot használ, így a cookie nem használható fejlécként és fordítva. Az űrlap 303-as válasza relatív `Location`-t ad, mert a Next.js a `request.url`-t a szerver saját címéből építi (a helyi stackben 0.0.0.0:3000), nem abból, amit a böngésző megnyitott; abszolút címmel a böngésző oda menne, ahol a cookie nem érvényes.
3. **A link az outbox eseményből jön.** A levélrekordban nincs törzs, ezért a mailbox a `sourceEventId` alapján kikeresi az `email-verification` rekordhoz tartozó `identityOutboxEvent`-et, és a payloadból olvassa a linket. Nincs új tárolt adat. Ha az eseményt a retention már törölte, a `link` `null`.

Az oldal szándékosan nincs az admin belépés mögött: annak globális rate limitje (10 másodpercenként 1) az E2E-t lassítaná. A helyi stack (`infra/local/compose.yaml`) saját titokkal bekapcsolja, és egy Playwright teszt (`apps/e2e/tests/mock-mailbox.spec.ts`) regisztrál, a végpontból kiolvassa a linket és megerősíti a címet.

**Ismert korlátok.** A cookie értéke nem jár le, csak a titok cseréjével érvénytelenedik. Egy nem Vercel gépet (pl. egy másik hosztot) a Vercel-jelzők és a Vercel build ellenőrzése nem véd: ha ott valaki bekapcsolja, a kód nem tudja megkülönböztetni a fejlesztői gépétől.

## Alternatívák

| Alternatíva                         | Előny                        | Hátrány                                             | Miért nem itt                                 |
| ----------------------------------- | ---------------------------- | --------------------------------------------------- | --------------------------------------------- |
| Az admin belépés mögé tenni         | Nincs külön titok            | A rate limit az E2E-t lassítja                      | A ticket kifejezetten kizárja                 |
| Sima `===` összehasonlítás          | Egyszerű                     | Az időzítés szivároghat (általános ismeret)         | Az állandó idejű összevetés olcsó             |
| A levéltörzset eltárolni            | Nem kell az outbox-kikeresés | Új adat, új séma, a link másodpéldányban            | Az esemény már tartalmazza a linket           |
| Csak a titok a cookie-ban           | Egyszerűbb                   | Egy kiszivárgott cookie a végpont kulcsa is         | A fix üzenet HMAC-je nem fedi fel a titkot    |
| Csak futásidejű ellenőrzés kéréskor | Nem akadályozza az indítást  | Egy rossz telepítés elindul, és hibázik kérésenként | Az `instrumentation.ts` indításkor megállítja |

## Fogalmak

- **Kill switch**: egy kapcsoló, amely alapból kikapcsolva tart egy veszélyes funkciót; itt a `MOCK_MAILBOX_ENABLED`.
- **Fail fast**: a hibás konfiguráció az indításkor derül ki, nem az első kérésnél.
- **Constant-time comparison**: az összehasonlítás ideje nem függ attól, hány karakter egyezik, így az idő mérésével nem találgatható ki a titok.
- **HMAC**: kulcsos hash; a titokkal aláírt üzenetből a titok nem fejthető vissza.
- **httpOnly cookie**: a böngésző JavaScriptje nem olvassa, így egy XSS nem viszi el.
- **Outbox**: az eseményt a szolgáltatás a saját tranzakciójában írja egy táblába ([0003](../adr/0003-transactional-outbox.md)); itt innen olvassuk vissza a linket.

## Mi romolhat el

| Hiba                                    | Védelem                                       | Teszt                                                                                         |
| --------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Kikapcsolva is elérhető                 | 404 az oldalon, a végponton és az unlockon    | `mock-mailbox.test.ts`: "the unlock form answers 404 and sets no cookie, even for the secret" |
| Kikapcsolva az oldal mégis válaszol     | A valódi oldal HTTP 404-et ad, cookie-val is  | `mock-mailbox-off.spec.ts` (E2E): "GET /en/mock-mailbox answers 404 with a valid ..."         |
| Vercelen bekapcsolva marad              | `VERCEL_ENV`/`VERCEL` tilt, a build is leáll  | `env.test.ts`, `instrumentation.test.ts`, `mock-mailbox-build-check.test.ts`                  |
| Rövid vagy hiányzó titok                | A hiba a mezőt nevezi meg                     | `env.test.ts`: "names MOCK_MAILBOX_SECRET when ..."                                           |
| Ottfelejtett rövid titok kikapcsolva    | Kikapcsolva a kulcsot nem ellenőrizzük        | `env.test.ts`, `instrumentation.test.ts`: "... leftover short MOCK_MAILBOX_SECRET"            |
| A kulcs csak az egyik csatornán működik | Egy közös, fejléc-biztos formátum             | `mock-mailbox.test.ts`: "a key of every visible ASCII character opens the endpoint ..."       |
| Más porton a cookie elveszik            | Relatív `Location` az unlock válaszában       | `mock-mailbox.test.ts`: "... redirects to a relative Location, not the server's address"      |
| A telepítési konfig bekapcsolja         | Szöveges ellenőrzés a telepítési fájlokon     | `deploy-config.test.ts`: "sets no mock mailbox setting"                                       |
| A cookie másik titokkal kiadva is nyit  | A cookie HMAC-je a jelenlegi titokra érvényes | `mock-mailbox.test.ts`: "a cookie issued under another secret does not open the page"         |
| Rossz kulcs cookie-t kap                | Hibás kulcsnál `?error=invalid`, nincs cookie | `mock-mailbox.test.ts`: "a wrong secret in the form goes back to the page with an error..."   |

## Interjúkérdések

1. **Miért nem elég, hogy a funkció alapból ki van kapcsolva?** Mert egy elírt vagy örökölt környezeti változó bekapcsolhatja. Ezért a Vercel build feltétel nélkül leáll vele, a `parseServerEnv` és az indítási hook is elutasítja a Vercel-jelzők mellett, és a deploy-config teszt őrzi, hogy a repo ne állítsa be.
2. **Mi a baj a sima `===` összehasonlítással?** Az egyező előtagnál tovább tart, így az időzítésből karakterenként kitalálható a titok. Itt mindkét oldalt HMAC-eljük, és `subtle.verify`-val hasonlítjuk össze, így a hossz sem számít.
3. **Miért HMAC van a cookie-ban, nem a titok?** Ha a cookie kiszivárog, nem derül ki belőle a végpont kulcsa, és a titok cseréjével érvénytelenedik. A hátrány: addig nem jár le.
4. **Miért az outbox eseményből jön a link, nem tárolt levéltörzsből?** A link már ott van az eseményben, a `sourceEventId` összeköti a két rekordot, így nincs új tárolt adat. Ára, hogy a retention után a link eltűnik.
5. **Miért nem az admin login mögött van?** Annak globális rate limitje az E2E teszteket fojtaná; a saját titok és a kill switch itt elegendő védelem egy fejlesztői eszközhöz.
