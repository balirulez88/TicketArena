# 84: Belépés és regisztráció rate limit

[Vissza a jegyzetekhez](index.md)

Ticket: `issues/84-sign-in-and-registration-rate-limits.md`, commit: még nincs, ADR: nincs új, spec: `docs/specs/accounts-orders-and-event-search.md`.

## Probléma

A belépés jelszót kérdez, ezért korlát nélkül ki lehet próbálni jelszavakat (brute force), a regisztráció pedig tömegesen gyárt fiókokat. A korlátnak a Redisre kell épülnie, de ha a Redis nem elérhető, nem szabad korlát nélkül beengedni a kéréseket. A már kiadott sessionök Postgresben vannak, ezeknek tovább kell működniük.

## Döntés

Három döntés számít (kód: `apps/web/src/server/identity/account-limits.ts`, bekötés: `routers/account.ts`).

1. **Fail closed.** A `limitStep` a `RateLimitedError`-t `TOO_MANY_REQUESTS`-re (`RATE_LIMITED`) fordítja, minden más hibát (elérhetetlen vagy nem konfigurált Upstash) `SERVICE_UNAVAILABLE`-re. A limiter nélkül nincs tippelési korlát, ezért inkább elutasítunk (fail closed: hiba esetén a biztonságos oldalra dőlünk). A fiókos session Postgresből oldódik fel, ezért a kiesés nem érinti.
2. **A "ellenőrzés, majd számlálás" race megszüntetése foglalással.** A jelszó-ellenőrzés két Lua script között fut. Ha a script csak ellenőrizne, majd a hibát később számolná, N párhuzamos kérés mind átmehetne a limit előtt (check-then-act race: az ellenőrzés és a módosítás nem atomi). Ezért a `BEFORE_SIGN_IN` ugyanabban az atomi lépésben ellenőriz és **foglal** (sorted set, score = foglalás ideje), és a határt a `hibák + le nem zárt foglalások` összeggel veti össze. Az eredmény után a kód háromféleképpen zárja le a próbálkozást: `failed` (rossz jelszó: a foglalásból számolt hiba lesz, `SIGN_IN_FAILED`), `succeeded` (siker: a foglalások megszűnnek, az IP visszakapja a helyét, de a lefoglalt percnyi email-hely elhasználva marad), vagy `release` (más hiba a verdikt előtt: a foglalás és a percnyi hely is visszakerül). Ha a kérés közben meghal, a foglalás 30 mp (`SIGN_IN_RESERVATION_MS`) után magától lejár. Ami ennél később zárul, nem kap verdiktet (`SERVICE_UNAVAILABLE`): a foglalás vége a belépés határideje, és a session-csere tranzakciója az utolsó lépésében ellenőrzi. Egy elkésett helyes jelszó így visszagörgeti a cserét, a bemutatott `ta_auth` érvényes marad, és új session sem jön létre. Az elkésett próbálkozás a jelszótól függetlenül `failed`-del zárul, így a következő elutasítás és annak `retryAfterMs` értéke sem árulja el, hogy a jelszó helyes volt. A hibaként számolás a limit felé téved, sosem azon túl.
3. **Fiókonkénti lassítás, kizárás nélkül.** 5 hiba után az adott emailre percenként egy próbálkozás megy át bármely IP-ről, és 15 perc hibamentesség után a korlát megszűnik. Kemény zárolás esetén bárki kizárhatná az áldozatot a saját fiókjából azzal, hogy az email címével hibázik. A lassítás a találgatást drágítja, a tulajdonost percenként még beengedi. A `release` a lassítás percnyi helyét is visszaadja, így egy verdikt előtt elhasaló kérés (nem rossz jelszó) nem viszi el a fiók következő percét. A sikeres belépés (`succeeded`) viszont elhasználja: különben egy helyes jelszó azonnal még egy tippet engedne ugyanarra a percre.

Kisebb döntések:

- **Hash-elt kulcsok.** A Redis kulcsban az IP és a normalizált email SHA-256 lenyomata van, nyers cím nem kerül a Redisbe.
- **Az óra az appé, nem a Redisé.** Az idő `ARGV[1]` (ms), így minden döntés az injektált órát követi, és a teszt órával játszhat. A kulcs-lejárat (`PEXPIRE`) csak a lejárt ablakok takarítása.
- **Megbízható IP.** A `trustedAddress` csak Vercelen hisz a platform fejlécnek, különben minden kliens az `unknown` közös vödörben van: szigorúbb, de a hamisított fejléc nem választhat limitet.
- **Regisztráció:** egyszerű ablakszámláló, 5 db IP-nként óránként.

## Alternatívák

| Alternatíva                                   | Előny                             | Hátrány                                               | Miért nem itt                                                 |
| --------------------------------------------- | --------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------- |
| Csak ellenőrzés előtte, számlálás a hiba után | Egyszerű, két külön lépés         | Párhuzamos kérések mind átmennek a határ előtt (race) | A foglalás atomi, ezért a párhuzamosság sem lépi túl a határt |
| Kemény zárolás 5 hiba után                    | Egyszerű modell                   | Bárki kizárhatja az áldozatot                         | Nincs áldozat-zárolás, csak lassítás                          |
| Fail open (Redis kiesésnél beenged)           | Kiesésnél is működik a belépés    | Kiesés alatt korlátlan jelszótippelés                 | Mint az admin login: biztonsági funkció fail closed           |
| Redis `TIME` az app órája helyett             | Nincs óraeltérés a példányok közt | A tesztelhetőség romlik, az injektált óra nem számít  | Az egész rendszer injektált órát használ                      |

## Fogalmak

- **Rate limit:** időablakonként megengedett próbálkozások száma.
- **Fail closed / fail open:** a limiter hibájakor elutasítunk, illetve beengedünk.
- **Check-then-act race:** két lépés (ellenőrzés, módosítás) között más kérés is beléphet.
- **Atomi Lua script:** a Redis egy scriptet megszakítás nélkül futtat, ezért az olvasás és írás egy lépés.
- **Foglalás (reservation):** a próbálkozás előre lefoglalja a helyét, majd hibává alakul, sikerrel zárul vagy (verdikt előtti hibánál) visszaadja.
- **Sorted set:** rendezett halmaz pontszámmal; itt a score a foglalás ideje, a `ZREMRANGEBYSCORE` a lejártakat törli.

## Mi romolhat el

Minden teszt az `apps/web/src/server/routers/account.test.ts` "rate limits" blokkjában van, ha nincs másként jelezve.

- **A 21. hibás belépés átmegy:** "the 21st failed sign-in from one IP within 15 minutes is RATE_LIMITED, even with the right password".
- **Fiókonkénti lassítás hibás:** "after 5 failures for one email: one attempt per minute from any IP, until 15 minutes pass without a failure".
- **Párhuzamos kérések túllépik a határt:** "30 concurrent failed sign-ins from one IP: at most 20 reach the password check" és "...for one email from different IPs: at most 5".
- **Sikeres belépés elhasznál egy helyet:** "a sign-in that succeeds gives its reserved attempt back to the address".
- **A küszöböt elérő próbálkozás mellé egy másik is átcsúszik:** "after four failures and a quiet minute, of many concurrent attempts for one email only one reaches the password check" (`account-limits.test.ts`).
- **Sikeres belépés visszaadja a percet:** "a successful sign-in while throttled uses up the minute: the next attempt is RATE_LIMITED".
- **Lejárt foglalás mellett még válaszol a kérés:** "a sign-in with %s that outlives its reservation gets no verdict and no session" (a jelszó-ellenőrzés egy táblazáron vár 30 mp-en túl).
- **Elkésett helyes jelszó kijelentkezteti a böngészőt:** "a signed-in browser's sign-in with %s that outlives its reservation leaves its session as it was" (a zár a principal feloldása és a foglalás után jön, egy másik kliens ugyanazzal a `ta_auth`-tal ellenőrzi).
- **Elkésett próbálkozás limitállapota elárulja a jelszót:** "a throttled sign-in with %s that outlives its reservation leaves the limits as a wrong one would" (a következő `RATE_LIMITED` `retryAfterMs` értéke és az engedés ideje mindkét esetben azonos).
- **Elveszett foglalás örökre blokkol:** "an attempt that is never settled holds its slot only for the reservation bound" (`account-limits.test.ts`).
- **Regisztrációs limit:** "the 6th registration from one IP within an hour is RATE_LIMITED".
- **Redis kiesése:** "while the rate-limit store is %s, sign-in and registration are refused and a signed-in session keeps working" (elérhetetlen és nem konfigurált esetre is).

## Interjúkérdések

1. **Miért foglalunk, és nem elég a hibák számlálása?** A jelszó-ellenőrzés a két script között fut, így párhuzamos kérések mind átmehetnének a számláló növekedése előtt. A `BEFORE_SIGN_IN` atomi lépésben ellenőriz és foglal, így legfeljebb a limitnyi kérés jut el a jelszóig (teszt: 30 párhuzamos kérés, legfeljebb 20, illetve 5).
2. **Mi történik, ha a kérés a foglalás után meghal?** A foglalás sorted set elem, 30 mp után a következő script törli (`ZREMRANGEBYSCORE`), és a kulcs `PEXPIRE`-rel is lejár. Egy összeomlott kérés legfeljebb 30 mp-ig tart helyet.
3. **Miért nincs kemény zárolás?** Zárolásnál a támadó a megcélzott email címével hibázva kizárhatná a tulajdonost. A percenkénti egy próbálkozás a találgatást lelassítja, a tulajdonost viszont nem zárja ki.
4. **Miért fail closed, és mi marad működőképes?** Limiter nélkül nincs jelszótippelési korlát, ezért a belépés és regisztráció `SERVICE_UNAVAILABLE`-t ad. A meglévő `ta_auth` session Postgresből oldódik fel, ezt a teszt bizonyítja.
5. **Miért az app órája, és miért hash-elt kulcs?** Az app órájával a döntések injektált, tesztelhető időt követnek, a Redis csak a lejárt kulcsokat takarítja. A kulcsban lenyomat van, így a Redisben nincs nyers IP vagy email.
