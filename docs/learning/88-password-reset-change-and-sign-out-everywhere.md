# 88: Jelszó-visszaállítás, jelszóváltoztatás, kijelentkezés mindenhonnan

[Vissza az indexhez](index.md)

Ticket: `issues/88-password-reset-change-and-sign-out-everywhere.md`. Commit: még nincs. Kapcsolódó ADR-ek: 0003 (outbox), 0032 (user session).

## Probléma

Aki elfelejtette a jelszavát, linket kér e-mailben. A link nem szivárogtathat ki semmit, és egy régi vagy kiszivárgott link nem állíthatja át később a jelszót. A rendszer oldalán: a visszaállítás, a jelszóváltoztatás, a "kijelentkezés mindenhonnan" és a belépés ugyanazt a felhasználót módosíthatja egyszerre. Ha ezek összeérnek, megmaradhat egy session a régi jelszóból.

## Döntés

1. **Token tárolás.** A reset token 32 véletlen bájt, az adatbázisba csak a SHA-256 hash kerül (`password-reset.ts`, `hashSessionToken`). Egyszer használatos és 30 perces (`PASSWORD_RESET_TTL_MS`). A nyers token csak az outbox eseményben (`user.password_reset_requested`) hagyja el a rendszert. A token és az esemény egy tranzakcióban jön létre (ADR 0003), a worker pedig a mock Notification szolgáltatásnak kézbesíti.
2. **Egyetlen feltételes `UPDATE` dönt.** A beváltás `updateMany where tokenHash, usedAt null, invalidatedAt null, expiresAt > now`. Ha `count === 0`, akkor `TokenInvalidError`. Ugyanabban a tranzakcióban az összes többi használatlan tokent is érvényteleníti, beállítja a jelszót és visszavonja a user összes sessionjét.
3. **Felhasználónkénti sorzár (`lockUser`).** Ez a `SELECT ... FOR UPDATE` a `users` soron (`user-sessions.ts`). A reset, a change, a sign out everywhere, a sign-in és a sima sign-out is ezt veszi el először (a sign-out annak a usernek a zárját, akié a sessionje), ezért felhasználónként egymás után futnak, és mindig azonos zársorrendben (user, utána a hozzá tartozó sorok), így nincs deadlock. Az `UPDATE` feltétele a zár megszerzése után értékelődik ki, ezért két párhuzamos beváltásból (A és B token is) pontosan egy nyer.
4. **A sign-in a zár alatt újraellenőrzi a hash-t** (`accounts.ts`). A jelszót zár nélkül, drága argon2-vel ellenőrzi. Ha közben reset vagy change commitolt, a hash megváltozott, és az új session a régi jelszóból élne tovább. Ezért a zár alatt összeveti a hash-t, és eltérésnél `INVALID_CREDENTIALS`. A `change` ugyanígy jár el.
5. **A hívó saját sessionje a zár alatt is élő** (`lockLiveSession`). A `change` és a `signOutEverywhere` a usert még a zár előtt, a cookie-ból azonosítja. Amíg a zárra vár, egy sign-out, reset vagy sign out everywhere megszüntetheti ezt a sessiont. Ezért a `lockUser` után a saját session sorát is zárolja (`FOR UPDATE`), és csak a zár után olvassa, él-e még. Az órát (`now()`) is csak e két zár után olvassa: a várakozás alatt a session le is járhat, és egy korábban leolvasott idő szerint még élőnek látszana. Ezt az időt használja minden írásához (`revokedAt`, `invalidatedAt`), ahogy a `reset` is a zár után olvassa az órát. Ha a session nem él, `AUTH_REQUIRED`, és semmi sem változik. A session sorzár azt az esetet is lefedi, amikor egy másik fiók sign-inje forgatja ki ugyanezt a sessiont.
6. **Limit és olcsó előszűrés argon2 előtt.** A `reset` nem igényel belépést. Ezért legelőször IP-nként limitál (`beforePasswordReset`: 15 percen belül 10, fail closed). Utána megnézi a token alakját (regex) és egy zár nélküli `findFirst`-tel, hogy létezik-e még használható token. Csak utána hash-el argon2-vel, és azt is a tranzakción kívül, hogy a zár ne tartson a hash-elés alatt. Így egy kitalált token nem kerül CPU-ba (DoS ellen). A döntést ettől még a zár alatti `UPDATE` hozza. A `change` a jelenlegi jelszót úgy ellenőrzi, mint egy sign-in a user e-mailjére: a `beforeSignIn` még argon2 előtt lefoglalja a próbálkozást, a rossz jelszó sikertelen próbálkozásnak számít (5 hiba után percenként egy), és ez is fail closed. Így egy ellopott session sem tippelhet gyorsabban, mint egy sign-in. A foglalás (30 s) mindkét argon2 műveletet lefedi: a jelenlegi jelszó ellenőrzését és az új hash-elését is. A foglalás vége a change határideje (deadline), amit a tranzakció a zárak és az írások után, utolsóként ellenőriz, ahogy a sign-in is: ha addigra lejárt, minden írás visszagördül (nincs új jelszó, visszavonás, token-érvénytelenítés). Lejárt foglalásnál a jó és a rossz jelszó is ugyanazt kapja: sikertelen próbálkozásnak számít, „lapsed”-ként logolódik (nem limiter-kiesésként), és `SERVICE_UNAVAILABLE` a válasz domain kód nélkül. Különben egy késve befutó jó jelszó elárulná magát, míg a rossz nem. A próbálkozást csak a tranzakció döntése után zárja le.
7. **Kérés: azonos válasz, csúszó ablakos, fail closed limit.** `requestReset` ismeretlen e-mailre is ugyanazt adja vissza, és akkor is, ha az ismert e-mail ágán a zár vagy az írás hibát dob: ezt csak user id-vel és a hiba nevével logolja (e-mail, token, link nélkül). A limit e-mailenként 3, IP-nként 10 bármely 60 percen belül (`beforeResetRequest`). Ez csúszó napló (sliding log): kulcsonként egy sorted set a kérések idejével, amelyet egy Lua script a `now - 60 perc` előtti elemekből kitakarít, majd mindkét kulcsot ugyanazzal az app órával ellenőrzi. Az elutasított kérést nem rögzíti. Fix ablaknál az ablak határán kétszer annyi kérés férne át, a csúszó ablaknál nem. Ha a Redis nem elérhető, a kérés elutasításra kerül (fail closed). **Maradék kompromisszum:** az ismeretlen e-mail ág azonnal visszatér, az ismert tranzakciót futtat és tokent ír, így a válaszidő elvileg elárulhatja, létezik-e a fiók. Az azonos válasz tartalmat véd, időzítést nem. Ez ismert, elfogadott kompromisszum (az architektúra doksiban is), nem mértem; a teljes aszinkron szétválasztás nem része ennek a ticketnek.

## Alternatívák

| Alternatíva                                 | Előny           | Hátrány                                                                     | Miért nem itt                                          |
| ------------------------------------------- | --------------- | --------------------------------------------------------------------------- | ------------------------------------------------------ |
| Nyers token mentése                         | Egyszerű        | Adatbázis-szivárgásnál minden link használható                              | A token véletlen, így sima SHA-256 elég (nincs szótár) |
| Argon2 a tokenre                            | Lassú hash      | Minden kérésnél költség, DoS-felület                                        | Véletlen tokenhez felesleges                           |
| Optimista verziószám, zár nélkül            | Nincs várakozás | Retry logika, könnyű elrontani                                              | A zár egyszerű, és a művelet ritka                     |
| Csak a feltételes `UPDATE`, user zár nélkül | Kevesebb zár    | Az A és B token párhuzamos beváltása is sikerülhet, a sign-in is átcsúszhat | A ticket kéri az "egy nyer" garanciát                  |
| Állapotmentes aláírt reset link (JWT)       | Nincs tábla     | Egyszeri használat és visszavonás nehéz                                     | Az érvénytelenítés itt követelmény                     |
| Fix ablakos limit (számláló + kezdőidő)     | Egy hash kulcs  | Az ablak határán dupla annyi kérés is átfér                                 | A ticket "bármely 60 percen belül" szabályt kér        |

## Fogalmak

- **Single-use token:** a beváltás atomikus állapotváltás (`usedAt`), nem olvasás utáni írás.
- **Row lock (`FOR UPDATE`):** a sort záró olvasás. A többi tranzakció a commitig vár rá.
- **Check-then-act race:** ellenőrzés és írás között az állapot megváltozhat. Megoldás: a feltétel az írásban él, vagy a zár alatt újraellenőrzünk.
- **Outbox:** az eseményt az üzleti írással egy tranzakcióban mentjük, a kézbesítés külön történik.
- **Fail closed:** ha a védelem nem elérhető, a kérést elutasítjuk.
- **Sliding log:** csúszó ablakos limit, amely minden kérés idejét eltárolja, és mindig az utolsó ablaknyi időt számolja.
- **Account enumeration:** a válaszból (vagy az időzítéséből) kiderül, hogy egy e-mail regisztrált-e.

## Mi romolhat el

- Két párhuzamos beváltás, vagy A és B token párhuzamosan: pontosan egy nyer, a másik `TOKEN_INVALID` (zár + feltételes `UPDATE`). A tesztek a `whileUserRowLocked` segítővel mindkét beváltást a sorzárra állítják, mielőtt bármelyik dönthetne (`routers/password-reset.test.ts`).
- Sign-out mögé sorolt change vagy sign out everywhere ugyanazzal a sessionnel: `AUTH_REQUIRED`, semmi sem változik. Reset mögé sorolt change: `INVALID_CREDENTIALS`, a reset jelszava marad. Sign out everywhere mögé sorolt change: `AUTH_REQUIRED` (`a password change or sign-out everywhere queued behind another change of the account`).
- A session sorára váró change vagy sign out everywhere, amelynek sessionje a várakozás alatt lejár: `AUTH_REQUIRED`, semmi sem változik (`a password change or sign-out everywhere whose session expires while it waits for the session row`, a `whileSessionRowLocked` segítővel és a hamis órával).
- A foglalás után commitoló change jó jelszóval, vagy a foglalás után ellenőrzött rossz jelszó: `PasswordChangeLapsedError`, semmi sem változik; a foglaláson belül a change commitol (`PasswordService.change keeps its sign-in reservation through both argon2 operations`, `identity/password-reset.test.ts`; a router szinten: `a password change that outlives its sign-in reservation`).
- Limit által elutasított reset vagy change nem futtat argon2-t (`a refused password request runs no argon2`, `identity/password-reset.test.ts`, a hasher seamen keresztül).
- A csúszó ablak határa: t0, +40, +50 perc után a +61 perces 4. kérés átmegy, a +62 perces 5. `RATE_LIMITED` (`the per-email window slides...`).
- Más fiókba belépett böngésző resetje nem törli a saját `ta_auth` cookie-ját (`a browser signed in to the reset account loses its ta_auth; one signed in to another account keeps it`).
- Reset B-vel után az A token halott, a jelszó B-é marad (`after a reset with B, A is TOKEN_INVALID...`). Change után mindkettő halott (`after a password change, both are TOKEN_INVALID`).
- Reset közben beérkező sign-in nem hagy élő sessiont (`a sign-in verified before the reset committed...`, `a sign-in that commits just before the reset loses its session to the reset`).
- Ismert és ismeretlen e-mail azonos válasza, ismert e-mailhez pontosan egy mock levél (`answers identically for a known and an unknown email...`).
- A jelszó, a token, a hash és a link nem kerül logba (`no password, reset token, its hash or link appears in a log line`).
- Confirmation token nem használható resetre (`a confirmation token is not a reset token`).

## Interjúkérdések

1. **Miért hash-eled a reset tokent, és miért nem argon2-vel?** Az adatbázis-szivárgás ne adjon használható linket. A token 256 bit véletlen, ezért nincs mit szótárral tippelni, a gyors SHA-256 elég. Az argon2 minden kérésnél CPU-t vinne.
2. **Hogyan garantálod, hogy két párhuzamos beváltásból csak egy sikerül?** A `lockUser` sorzár sorba állítja őket, a feltételes `UPDATE` pedig a zár megszerzése után értékelődik ki. A második már nem talál használatlan tokent, és `count === 0` miatt `TOKEN_INVALID` lesz.
3. **Miért kell a sign-in-nek újra ellenőriznie a hash-t?** A jelszót zár nélkül ellenőrzi, mert az argon2 lassú. Ha közben reset commitolt és visszavonta a sessionöket, az új session a régi jelszóból élne tovább. A zár alatti összevetés ezt kizárja.
4. **Hogyan védekezik a `reset` DoS ellen?** Nincs belépés, ezért először IP-nként limitál (fail closed), aztán a token alakját és létezését olcsón ellenőrzi, mielőtt argon2-t futtatna. A drága hash a zárat sem tartja.
5. **Mit nem old meg az azonos válasz?** Az időzítést. Az ismeretlen e-mail ág gyorsabb, mert nem ír tokent és eseményt. Teljes védelemhez a munkát aszinkron módon kellene végezni mindkét ágon.
6. **Miért nem elég a userId-t a tranzakció előtt feloldani a sign out everywhere-nél?** Mert a zárra várás alatt a hívó sessionje megszűnhet. A zár után a saját session sorát is zárolni és újraolvasni kell, különben egy már kijelentkezett session is végrehajthatná a műveletet. Az órát is a zárak után kell olvasni, különben egy várakozás közben lejárt session még élőnek látszana.
7. **Miért kell a change foglalásának az új jelszó hash-elését is lefednie?** Mert ha a foglalást a hash-elés előtt lezárnánk, egy későn érkező jó jelszó mégis commitolna, a rossz viszont elutasítást kapna: a válasz különbsége elárulná a jelszót, és a limit már nem számolná a próbálkozást. A határidőt a tranzakció belül ellenőrzi, így késve semmi sem commitol.
