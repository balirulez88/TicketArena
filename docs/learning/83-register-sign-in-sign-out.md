# 83: Regisztráció, belépés és kilépés

[Vissza a jegyzetekhez](index.md)

Ticket: `issues/83-register-sign-in-sign-out.md`, commit: még nincs, ADR: [0032](../adr/0032-own-database-sessions-and-argon2id.md) (módosítja a 0012-t), spec: `docs/specs/accounts-orders-and-event-search.md`.

## Probléma

A vásárlók eddig névtelen vendégek voltak (`ta_session` cookie). Fiókhoz regisztráció, több eszközön belépés és egy eszközről kilépés kell, később "kilépés mindenhol" és jelszó-visszaállítás, ezeknek azonnal meg kell szüntetniük a munkameneteket. A belépés közben a vásárló nem veszítheti el a helyét a várószobában.

## Döntés

Három döntés számít (kód: `apps/web/src/server/identity/`, procedure-ök: `routers/account.ts`).

1. **Saját adatbázis-session, csak a hash tárolva.** A belépés egy véletlen 256 bites tokent készít (`newSessionToken`), a cookie ezt viszi, a Postgres (`identity` séma) csak a SHA-256 lenyomatát tárolja. Szivárgó `user_sessions` tábla így semmit nem hitelesít. Sima SHA-256 elég, mert a token véletlen, nincs szótár, amit végig lehetne próbálni. A session abszolút 30 napig él (használat nem hosszabbítja), és a `revokedAt` bármikor megszünteti. A `findLiveSession` ismeretlen, rossz alakú, visszavont vagy lejárt tokenre vendéget ad.
2. **Két cookie.** A `ta_auth` (httpOnly, Secure, SameSite=Lax) hitelesít; a `ta_session` marad az eszköz azonosítója, és önmagában soha nem hitelesít. Mivel a várószoba és az admission a `ta_session`-re épül (ADR 0008), a belépés nem változtatja meg, így a sorban állás megmarad.
3. **Minden belépés friss tokent ad, és ugyanabban a tranzakcióban visszavonja a böngésző korábbi sessionjét** (`register` és `signIn` az `accounts.ts`-ben). Így egy belépés előtt elültetett token értéktelen (session fixation elleni védelem). A fiók többi sessionje érintetlen, kilépéskor is.

Két kisebb, de védhető döntés:

- **Jelszó: argon2id** a `@node-rs/argon2`-vel (OWASP minimum: 19 MiB, 2 menet, 1 szál; a paraméterek a hashben utaznak, ezért később emelhetők). 12-128 karakter.
- **Egységes `INVALID_CREDENTIALS`.** Ismeretlen email esetén is lefut egy argon2 ellenőrzés egy fix "dummy" hash ellen (`verifyPassword`), így az időmérés sem árulja el, létezik-e a fiók. A regisztráció viszont `EMAIL_TAKEN`-nel utasítja el a már foglalt címet: tudatosan elfogadott account enumeration, cserébe érthetőbb a regisztráció. Az email normalizált (trim, kisbetű), és a unique index dönt a párhuzamos regisztrációról (`createMany` `skipDuplicates`-szel, `count === 0` esetén elutasítás).

## Alternatívák

| Alternatíva                                     | Előny                        | Hátrány                                                                                                                    | Miért nem itt                                                                                    |
| ----------------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Auth.js                                         | Kész megoldás                | A credentials provider csak JWT sessiont enged, ez szerveroldalon nem vonható vissza                                       | Kilépés mindenhol és jelszó-visszaállítás nem tudná megszüntetni az ellopott sessiont (ADR 0032) |
| Better Auth                                     | Kész táblák és route-ok      | Saját táblák és cookie-modell ütközik a szolgáltatásonkénti sémával (ADR 0009) és a tRPC contextben feloldott principallal | Az identity modul tulajdonolja a sémát                                                           |
| Aláírt állapotmentes cookie (mint a `ta_admin`) | Nincs DB-olvasás             | Lejáratig nem vonható vissza                                                                                               | A visszavonás követelmény                                                                        |
| Egy cookie eszköznek és fióknak                 | Egyszerűbb                   | A belépés megváltoztatná az eszköz-azonosítót, a vásárló elveszítené a queue-helyét                                        | Külön `ta_session` és `ta_auth`                                                                  |
| `crypto.scrypt`                                 | Beépített, nincs natív modul | GPU támadás ellen gyengébb argon2id-nél hasonló költségen                                                                  | A natív modul ára vállalható                                                                     |

## Fogalmak

- **Session fixation:** a támadó elültet egy ismert session azonosítót az áldozat böngészőjében, és a belépés után használja. A friss token és a régi visszavonása zárja ki.
- **Abszolút lejárat:** a session a kiadástól számított fix idő után lejár, akárhányszor használták.
- **Revocation:** a szerver oldali visszavonás; ezt a JWT-s, állapotmentes session nem tudja.
- **argon2id:** memóriaigényes jelszó-hash, amely a GPU-s törést drágítja.
- **Account enumeration:** annak kiderítése, hogy egy email regisztrált-e.
- **Principal:** a feloldott hívó (`guest` vagy `user`); az `IdentityService.resolve` adja, és csak akkor olvas DB-t, ha van `ta_auth` cookie.

## Mi romolhat el

Minden teszt az `apps/web/src/server/routers/account.test.ts`-ben van, ha nincs másként jelezve.

- **Elültetett token belépés után is él:** "a token planted in the browser before sign-in does not authenticate afterwards".
- **Belépés nem vonja vissza a régit, vagy nem ad újat:** "issues a ta_auth different from every earlier one and revokes the session this browser presented".
- **Fiók-kiderítés belépésnél:** "a wrong password and an unknown email answer INVALID_CREDENTIALS identically and set no cookie". (Az időmérést a teszt nem méri; a dummy hash a kódban van.)
- **Ugyanaz az email más írásmóddal:** "stores the email normalized, so the same address in another case or spacing is refused as taken".
- **Jelszóhossz-határok:** 11 és 129 karakter elutasítva a mező nevével, 12 és 128 elfogadva.
- **A `ta_session` önmagában hitelesít:** "a valid ta_session with no ta_auth is a guest"; lejárt és visszavont tokenre külön teszt.
- **Kilépés után újra használható token, vagy a többi eszköz kiesik:** "clears the cookie and the signed-out token is never accepted again, while the user's other sessions keep working".
- **Jelszó vagy token a logban:** "no password, token or token hash appears in a log line of the account procedures".
- **Hiányzó natív bináris Vercelen:** a `deploy-config.test.ts` a `next.config.ts` trace-listáját és a lockfile-t ellenőrzi a linux-x64-gnu binárisra, a CI pedig a valódi Linux production build `route.js.nft.json` trace-ét (`tooling/argon2-trace.mjs`).
- **Fiókváltás ugyanazon az eszközön:** az idempotens `placeOrder`-ismétlés csak a rendelés saját vevőjének ad választ, másnak `IDEMPOTENCY_KEY_REUSED`. Ki- és belépéskor a kliens megszakítja a futó kéréseket, és nullázza a gyorsítótárat, így az előző fiók rendelése nem marad a képernyőn.
- **Katalógus-limit a session-lookup előtt:** a principalt csak az azt használó eljárások oldják fel, így egy elutasított katalóguskérés hamis `ta_auth`-tal sem ér adatbázist.

## Interjúkérdések

1. **Miért nem JWT?** A JWT-t lejáratig nem lehet visszavonni, így a kilépés mindenhol és a jelszó-visszaállítás nem érne el semmit. Itt minden kérés egy indexelt sort olvas a token hash alapján, ez az ár (ADR 0032), és DB-kiesésnél a belépettek kérései buknak, a vendégeké nem.
2. **Miért csak a hash kerül az adatbázisba, és miért elég a SHA-256?** Így a táblaszivárgás nem ad használható tokent. A token 256 bit véletlen, ezért nincs szótártámadás, lassú jelszó-hash nem kell.
3. **Mi a session fixation, és hogyan védekezik a kód?** Egy előre ismert token a belépés után hitelesítene. Minden belépés friss tokent ad, és ugyanabban a tranzakcióban visszavonja a böngésző korábbi sessionjét.
4. **Miért két cookie?** A várószoba és az admission az eszköz `ta_session`-jére épül; ha a belépés ezt cserélné, a vásárló elveszítené a sorban elfoglalt helyét. A `ta_auth` csak a hitelesítést viszi.
5. **Miért van dummy hash, és mégis miért árulja el a regisztráció a foglalt emailt?** A dummy hash az ismeretlen emailnél is egy argon2 ellenőrzést költ, így a belépés ideje nem árul el semmit. A regisztrációnál a világos hibaüzenetet választottuk az enumeration ellen, ez tudatos, dokumentált kompromisszum.
