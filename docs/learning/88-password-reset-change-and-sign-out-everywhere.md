# 88: Jelszó-visszaállítás, jelszóváltoztatás, kijelentkezés mindenhonnan

[Vissza az indexhez](index.md)

Ticket: `issues/88-password-reset-change-and-sign-out-everywhere.md`. Commit: még nincs. Kapcsolódó ADR-ek: 0003 (outbox), 0032 (user session).

## Probléma

Aki elfelejtette a jelszavát, linket kér e-mailben. A link nem szivárogtathat ki semmit, és egy régi vagy kiszivárgott link nem állíthatja át később a jelszót. A rendszer oldalán: a visszaállítás, a jelszóváltoztatás, a "kijelentkezés mindenhonnan" és a belépés ugyanazt a felhasználót módosíthatja egyszerre. Ha ezek összeérnek, megmaradhat egy session a régi jelszóból.

## Döntés

1. **Token tárolás.** A reset token 32 véletlen bájt, az adatbázisba csak a SHA-256 hash kerül (`password-reset.ts`, `hashSessionToken`). Egyszer használatos és 30 perces (`PASSWORD_RESET_TTL_MS`). A nyers token csak az outbox eseményben (`user.password_reset_requested`) hagyja el a rendszert. A token és az esemény egy tranzakcióban jön létre (ADR 0003), a worker pedig a mock Notification szolgáltatásnak kézbesíti.
2. **Egyetlen feltételes `UPDATE` dönt.** A beváltás `updateMany where tokenHash, usedAt null, invalidatedAt null, expiresAt > now`. Ha `count === 0`, akkor `TokenInvalidError`. Ugyanabban a tranzakcióban az összes többi használatlan tokent is érvényteleníti, beállítja a jelszót és visszavonja a user összes sessionjét.
3. **Felhasználónkénti sorzár (`lockUser`).** Ez a `SELECT ... FOR UPDATE` a `users` soron (`user-sessions.ts`). A reset, a change, a sign out everywhere és a sign-in is ezt veszi el először, ezért felhasználónként egymás után futnak, és mindig azonos zársorrendben (user, utána a hozzá tartozó sorok), így nincs deadlock. Az `UPDATE` feltétele a zár megszerzése után értékelődik ki, ezért két párhuzamos beváltásból (A és B token is) pontosan egy nyer.
4. **A sign-in a zár alatt újraellenőrzi a hash-t** (`accounts.ts`). A jelszót zár nélkül, drága argon2-vel ellenőrzi. Ha közben reset vagy change commitolt, a hash megváltozott, és az új session a régi jelszóból élne tovább. Ezért a zár alatt összeveti a hash-t, és eltérésnél `INVALID_CREDENTIALS`. A `change` ugyanígy jár el, és `AuthRequiredError` a hiba, ha a saját sessionje közben megszűnt.
5. **Olcsó előszűrés argon2 előtt.** A `reset` nem igényel belépést és nincs rate limitje. Ezért előbb megnézi a token alakját (regex) és egy zár nélküli `findFirst`-tel, hogy létezik-e még használható token. Csak utána hash-el argon2-vel, és azt is a tranzakción kívül, hogy a zár ne tartson a hash-elés alatt. Így egy kitalált token nem kerül CPU-ba (DoS ellen). A döntést ettől még a zár alatti `UPDATE` hozza.
6. **Kérés: azonos válasz, fail closed limit.** `requestReset` ismeretlen e-mailre is ugyanazt adja vissza. A limit e-mailenként 3, IP-nként 10 óránként (`beforeResetRequest`, Redis Lua). Ha a Redis nem elérhető, a kérés elutasításra kerül (fail closed). **Maradék kompromisszum:** az ismeretlen e-mail ág azonnal visszatér, az ismert tranzakciót futtat és tokent ír, így a válaszidő elvileg elárulhatja, létezik-e a fiók. Az azonos válasz tartalmat véd, időzítést nem. Ez ismert, elfogadott kompromisszum, nem mértem.

## Alternatívák

| Alternatíva                                 | Előny           | Hátrány                                                                     | Miért nem itt                                          |
| ------------------------------------------- | --------------- | --------------------------------------------------------------------------- | ------------------------------------------------------ |
| Nyers token mentése                         | Egyszerű        | Adatbázis-szivárgásnál minden link használható                              | A token véletlen, így sima SHA-256 elég (nincs szótár) |
| Argon2 a tokenre                            | Lassú hash      | Minden kérésnél költség, DoS-felület                                        | Véletlen tokenhez felesleges                           |
| Optimista verziószám, zár nélkül            | Nincs várakozás | Retry logika, könnyű elrontani                                              | A zár egyszerű, és a művelet ritka                     |
| Csak a feltételes `UPDATE`, user zár nélkül | Kevesebb zár    | Az A és B token párhuzamos beváltása is sikerülhet, a sign-in is átcsúszhat | A ticket kéri az "egy nyer" garanciát                  |
| Állapotmentes aláírt reset link (JWT)       | Nincs tábla     | Egyszeri használat és visszavonás nehéz                                     | Az érvénytelenítés itt követelmény                     |

## Fogalmak

- **Single-use token:** a beváltás atomikus állapotváltás (`usedAt`), nem olvasás utáni írás.
- **Row lock (`FOR UPDATE`):** a sort záró olvasás. A többi tranzakció a commitig vár rá.
- **Check-then-act race:** ellenőrzés és írás között az állapot megváltozhat. Megoldás: a feltétel az írásban él, vagy a zár alatt újraellenőrzünk.
- **Outbox:** az eseményt az üzleti írással egy tranzakcióban mentjük, a kézbesítés külön történik.
- **Fail closed:** ha a védelem nem elérhető, a kérést elutasítjuk.
- **Account enumeration:** a válaszból (vagy az időzítéséből) kiderül, hogy egy e-mail regisztrált-e.

## Mi romolhat el

- Két párhuzamos beváltás, vagy A és B token párhuzamosan: pontosan egy nyer, a másik `TOKEN_INVALID` (zár + feltételes `UPDATE`, `password-reset.test.ts`).
- Reset B-vel után az A token halott, a jelszó B-é marad (`after a reset with B, A is TOKEN_INVALID...`). Change után mindkettő halott (`after a password change, both are TOKEN_INVALID`).
- Reset közben beérkező sign-in nem hagy élő sessiont (`a sign-in verified before the reset committed...`, `a sign-in that commits just before the reset loses its session to the reset`).
- Ismert és ismeretlen e-mail azonos válasza, ismert e-mailhez pontosan egy mock levél (`answers identically for a known and an unknown email...`).
- A jelszó, a token, a hash és a link nem kerül logba (`no password, reset token, its hash or link appears in a log line`).
- Confirmation token nem használható resetre (`a confirmation token is not a reset token`).

## Interjúkérdések

1. **Miért hash-eled a reset tokent, és miért nem argon2-vel?** Az adatbázis-szivárgás ne adjon használható linket. A token 256 bit véletlen, ezért nincs mit szótárral tippelni, a gyors SHA-256 elég. Az argon2 minden kérésnél CPU-t vinne.
2. **Hogyan garantálod, hogy két párhuzamos beváltásból csak egy sikerül?** A `lockUser` sorzár sorba állítja őket, a feltételes `UPDATE` pedig a zár megszerzése után értékelődik ki. A második már nem talál használatlan tokent, és `count === 0` miatt `TOKEN_INVALID` lesz.
3. **Miért kell a sign-in-nek újra ellenőriznie a hash-t?** A jelszót zár nélkül ellenőrzi, mert az argon2 lassú. Ha közben reset commitolt és visszavonta a sessionöket, az új session a régi jelszóból élne tovább. A zár alatti összevetés ezt kizárja.
4. **Hogyan védekezik a `reset` DoS ellen?** Nincs belépés és rate limit, ezért a token alakját és létezését olcsón ellenőrzi, mielőtt argon2-t futtatna. A drága hash a zárat sem tartja.
5. **Mit nem old meg az azonos válasz?** Az időzítést. Az ismeretlen e-mail ág gyorsabb, mert nem ír tokent és eseményt. Teljes védelemhez a munkát aszinkron módon kellene végezni mindkét ágon.
