# 87: Mock mailbox

[Vissza a jegyzetekhez](index.md)

Ticket: `issues/87-mock-mailbox.md`, commit: még nincs, ADR: nincs új (az identity outbox: [0003](../adr/0003-transactional-outbox.md)), spec: `docs/specs/accounts-orders-and-event-search.md`.

## Probléma

A mock Notification szolgáltatás csak azt jegyzi fel, kinek és melyik sablonnal ment levél, a törzset nem. Fejlesztés és E2E közben viszont kell a megerősítő link, különben a regisztráció végig nem tesztelhető. Ez a nézet működő linkeket ad ki, ezért ha élesben bekapcsolva marad, bárki átvehet fiókokat.

## Döntés

Három döntés számít (kód: `apps/web/src/server/mock-mailbox.ts`, `apps/web/src/server/env.ts`).

1. **Alapból kikapcsolt, élesben tiltott.** Kikapcsolva (`MOCK_MAILBOX_ENABLED` nem `true`) az oldal és a végpont 404-et ad, titokkal is. Bekapcsolva legalább 32 bájtos `MOCK_MAILBOX_SECRET` kell. A `mockMailboxRule` minden `VERCEL_ENV` értéknél (production, preview, development) elutasítja a bekapcsolást, és a hibaüzenet a `MOCK_MAILBOX_ENABLED` mezőt nevezi meg. A szabályt a `parseServerEnv` és a `parseMockMailboxEnv` is használja; utóbbit az `instrumentation.ts` indításkor hívja, így egy rosszul beállított Vercel-telepítés el sem kezd kiszolgálni. A `deploy-config.test.ts` külön rögzíti, hogy a repo telepítési fájljai (`vercel.json`, `deploy.yml`, a két `fly.toml`) nem is említik a `MOCK_MAILBOX` beállításokat.
2. **Állandó idejű titokellenőrzés, és a cookie nem a titkot tartalmazza.** A `x-mock-mailbox-key` fejléc értékét a kód HMAC-ként hasonlítja össze (`signHex` + `subtle.verify`), így sem a hossz, sem az egyező előtag nem szivárog az időzítésből. Az "unlock" űrlap egy `httpOnly`, `secure`, `sameSite: strict` cookie-t állít be, amelyben a titokkal képzett HMAC van egy fix üzenetről, nem maga a titok. A két ellenőrzés különböző üzenet-előtagot használ, így a cookie nem használható fejlécként és fordítva.
3. **A link az outbox eseményből jön.** A levélrekordban nincs törzs, ezért a mailbox a `sourceEventId` alapján kikeresi az `email-verification` rekordhoz tartozó `identityOutboxEvent`-et, és a payloadból olvassa a linket. Nincs új tárolt adat. Ha az eseményt a retention már törölte, a `link` `null`.

Az oldal szándékosan nincs az admin belépés mögött: annak globális rate limitje (10 másodpercenként 1) az E2E-t lassítaná. A helyi stack (`infra/local/compose.yaml`) saját titokkal bekapcsolja, és egy Playwright teszt (`apps/e2e/tests/mock-mailbox.spec.ts`) regisztrál, a végpontból kiolvassa a linket és megerősíti a címet.

**Ismert korlátok.** A cookie értéke nem jár le, csak a titok cseréjével érvénytelenedik. A nem Vercel gépeket (pl. egy másik hoszt) csak a `VERCEL_ENV` védi: ha ott valaki bekapcsolja, a kód nem tudja megkülönböztetni a fejlesztői gépétől.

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

| Hiba                                   | Védelem                                          | Teszt                                                                                         |
| -------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| Kikapcsolva is elérhető                | 404 az oldalon, a végponton és az unlockon       | `mock-mailbox.test.ts`: "the unlock form answers 404 and sets no cookie, even for the secret" |
| Vercelen bekapcsolva marad             | A `mockMailboxRule` minden `VERCEL_ENV`-nél tilt | `env.test.ts` (`refuses an enabled mailbox under VERCEL_ENV=...`), `instrumentation.test.ts`  |
| Rövid vagy hiányzó titok               | A hiba a mezőt nevezi meg                        | `env.test.ts`: "names MOCK_MAILBOX_SECRET when ..."                                           |
| A telepítési konfig bekapcsolja        | Szöveges ellenőrzés a telepítési fájlokon        | `deploy-config.test.ts`: "sets no mock mailbox setting"                                       |
| A cookie másik titokkal kiadva is nyit | A cookie HMAC-je a jelenlegi titokra érvényes    | `mock-mailbox.test.ts`: "a cookie issued under another secret does not open the page"         |
| Rossz kulcs cookie-t kap               | Hibás kulcsnál `?error=invalid`, nincs cookie    | `mock-mailbox.test.ts`: "a wrong secret in the form goes back to the page with an error..."   |

## Interjúkérdések

1. **Miért nem elég, hogy a funkció alapból ki van kapcsolva?** Mert egy elírt vagy örökölt környezeti változó bekapcsolhatja. Ezért a `parseServerEnv` és az indítási hook is elutasítja a bekapcsolást minden `VERCEL_ENV`-nél, és a deploy-config teszt őrzi, hogy a repo ne állítsa be.
2. **Mi a baj a sima `===` összehasonlítással?** Az egyező előtagnál tovább tart, így az időzítésből karakterenként kitalálható a titok. Itt mindkét oldalt HMAC-eljük, és `subtle.verify`-val hasonlítjuk össze, így a hossz sem számít.
3. **Miért HMAC van a cookie-ban, nem a titok?** Ha a cookie kiszivárog, nem derül ki belőle a végpont kulcsa, és a titok cseréjével érvénytelenedik. A hátrány: addig nem jár le.
4. **Miért az outbox eseményből jön a link, nem tárolt levéltörzsből?** A link már ott van az eseményben, a `sourceEventId` összeköti a két rekordot, így nincs új tárolt adat. Ára, hogy a retention után a link eltűnik.
5. **Miért nem az admin login mögött van?** Annak globális rate limitje az E2E teszteket fojtaná; a saját titok és a kill switch itt elegendő védelem egy fejlesztői eszközhöz.
