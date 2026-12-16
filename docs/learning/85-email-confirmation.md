# 85: E-mail-cím megerősítése

[Vissza a jegyzetekhez](index.md)

Ticket: `issues/85-email-confirmation.md`, commit: még nincs, ADR: [0003](../adr/0003-transactional-outbox.md) (outbox), [0009](../adr/0009-per-service-schemas.md) (szolgáltatásonkénti séma), spec: `docs/specs/accounts-orders-and-event-search.md`.

## Probléma

A regisztrált felhasználó e-mail-címe addig nem megbízható, amíg nem bizonyította, hogy az övé: egy linken kell megerősítenie. A rendszer oldaláról a link kiadása és a levél kérése nem eshet szét (token nélküli levél vagy levél nélküli token), a linket pedig pontosan egyszer lehet beváltani, párhuzamos kérések mellett is. Az újraküldés pedig nem lehet e-mail-bombázó eszköz.

## Döntés

Három döntés számít (kód: `apps/web/src/server/identity/email-confirmation.ts`).

1. **Token és esemény egy tranzakcióban.** Az `issueConfirmation` egyetlen tranzakcióban érvényteleníti a felhasználó korábbi használatlan tokenjeit, eltárolja az új token hash-ét (24 óra), és `user.verification_requested` sort ír az identity outboxba. A regisztráció és az újraküldés is ezt hívja. A nyers token csak az eseményben (a linkben) hagyja el a szolgáltatást. Az outbox relay és a mock Notification a szokásos úton viszi tovább; a Notification dedupe-kulccsal kezeli a dupla kézbesítést, így egy üzenetből egy levélrekord lesz.
2. **Beváltás egyetlen feltételes `UPDATE`-tel.** A `confirm` egy `UPDATE ... WHERE tokenHash = ... AND usedAt IS NULL AND invalidatedAt IS NULL AND expiresAt > now RETURNING` utasítást futtat, ugyanabban a tranzakcióban állítja be az `emailVerifiedAt`-et. Két párhuzamos beváltásból a második megvárja a sorzárat, újraértékeli a `WHERE`-t (READ COMMITTED), és nem talál sort. Az ismeretlen, lejárt, használt, érvénytelenített és rossz alakú token mind ugyanaz a `TOKEN_INVALID`, így egy találgatás semmit nem tud meg.
3. **Az újraküldés fail closed limittel.** Felhasználónként 1 / 60 mp és 5 / 24 óra, két fix ablakkal a közös Upstash tárban (`confirmation-resend-limit.ts`). A napi ablakot csak az számolja, amit a perces limit átengedett. Ha a tár nem elérhető vagy nincs beállítva, az újraküldés elutasul (nem engedi át), mert különben a Notification korlátlanul küldhetne. A megerősített felhasználó kérése sikeres no-op, és a limit előtt dől el, így nem fogyasztja a keretet.

Apróbb döntések: a link relatív (`/<locale>/confirm-email?token=...`), mert a `Host` fejlécből épített abszolút URL-t hamisítani lehetne (`.devflow/questions.md`); az oldal a böngészőben váltja be a tokent, nem szerveroldali renderelésnél, így egy levélszkenner GET-je nem égeti el.

**Egy zárolási sorrend:** a `confirm` és a `resend` is előbb a user sort zárolja (`FOR UPDATE`), és csak utána nyúl a tokenekhez. A `confirm` a tokenből zár nélkül kikeresi a `userId`-t, zárolja a usert, csak ezután olvassa az órát (a várakozás alatt lejárt link már nem érvényes), majd a feltételes `UPDATE` dönt a token sorsáról. Ha közben egy resend már érvénytelenítette a tokent, a link `TOKEN_INVALID`. Eredetileg a `confirm` előbb a tokent, aztán a usert zárolta, a `resend` fordítva, így egy átfedő kéréspár deadlockba futott, és az egyik kérés 500-as hibát kapott. A review ezt kiszúrta, és a javítás egységes sorrendet vezetett be.

## Alternatívák

| Alternatíva                             | Előny                   | Hátrány                                                      | Miért nem itt                                      |
| --------------------------------------- | ----------------------- | ------------------------------------------------------------ | -------------------------------------------------- |
| Levél küldése közvetlenül a kérésben    | Egyszerű                | Ha a küldés vagy a commit elbukik, token és levél szétesik   | Az outbox ugyanabban a tranzakcióban ír (ADR 0003) |
| Először olvas (`SELECT`), aztán ír      | Olvashatóbb             | Két párhuzamos kérés is látja érvényesnek, mindkettő nyerhet | Az egy feltételes `UPDATE` atomikus                |
| Állapotmentes, aláírt (JWT-szerű) token | Nincs tárolás           | Nem vonható vissza, nem egyszer használatos                  | Az újraküldés érvényteleníti a régit               |
| Fail open limit (mint a katalógusé)     | Az outage nem akadályoz | Korlátlan levélküldés                                        | A spec itt fail closed-ot ír                       |

## Fogalmak

- **Transactional outbox:** az esemény ugyanabban az adatbázis-tranzakcióban kerül egy táblába, mint az üzleti változás; egy relay később publikálja.
- **Idempotens fogyasztó:** ugyanazt az üzenetet kétszer feldolgozva ugyanaz az eredmény; itt a dedupe-kulcs adja.
- **Feltételes update mint zár:** a `WHERE` feltétel és a sorzár együtt dönt, külön zárolás nélkül.
- **READ COMMITTED:** a várakozó utasítás a commitolt sort újra kiértékeli.
- **Fixed window rate limit:** időablakonként számláló; egyszerű, de az ablak szélén torlódhat.
- **Fail closed:** hiba esetén a művelet tilos, nem engedett.
- **Deadlock:** két tranzakció ellentétes sorrendben zárol, a Postgres az egyiket megszakítja.

## Mi romolhat el

- **Kétszer beváltott token:** "two concurrent redemptions of a valid, unused token: exactly one succeeds, the other is TOKEN_INVALID" (`routers/email-confirmation.test.ts`); használt és lejárt tokenre külön teszt, a 24 órás határral.
- **Régi link él az újraküldés után:** "a resend invalidates every earlier token of the user; only the newest link confirms".
- **Levélbombázás:** "a second resend within 60 seconds is RATE_LIMITED", "the sixth resend within 24 hours is RATE_LIMITED", és "the limit is per user".
- **Limit-tár kiesése:** "fails closed while the limiter's store is unreachable, sending nothing".
- **Megerősített felhasználó fogyasztja a keretet:** "a resend for a confirmed user succeeds, sends nothing and uses up no limit".
- **Dupla kézbesítés, dupla levél:** `apps/worker/src/email-verification-flow.test.ts`, "records exactly one confirmation email ..., also when the message is delivered twice".
- **Token a logban:** "no token or link appears in a log line of registration, resend or confirmation".
- **Az identity outbox láthatatlan az adminnak:** "shows the identity outbox's rows" (`admin.feed`).
- **Confirm és resend deadlock:** "a confirmation that overlaps a resend for the same user waits for it, and the replaced link is TOKEN_INVALID" (a resend és a confirm egy zárolt user sorra vár, a zár elengedésekor pont az az átfedés jön létre, amely ellentétes sorrendnél deadlockot okozna).
- **Zár alatt lejáró link:** "a link that expires while its confirmation waits for the user row is TOKEN_INVALID and stays unused" (az óra a user zár megszerzése után olvasódik, így a zárra várás alatt lejárt link nem váltható be).

## Interjúkérdések

1. **Miért outbox, és nem közvetlen küldés?** A token és a levélkérés egy tranzakcióban születik, így pontosan akkor van levél, amikor van token. A relay később, újrapróbálhatóan publikál.
2. **Hogyan lesz pontosan egy sikeres beváltás párhuzamosan?** Egy feltételes `UPDATE ... RETURNING`; a vesztes megvárja a sorzárat, és a commitolt `usedAt` miatt nem talál sort, ezért `TOKEN_INVALID`.
3. **Miért csak a hash van az adatbázisban?** Szivárgó tábla nem ad használható linket. A token véletlen 256 bit, ezért sima SHA-256 elég.
4. **Miért fail closed a limit, és mi az ára?** Limit nélkül a Notification korlátlanul küldene. Ára, hogy a tár kiesésekor senki nem kap új linket.
5. **Hogyan kerüli el a confirm és a resend a deadlockot?** Mindkettő ugyanabban a sorrendben zárol: előbb a user sort, aztán a tokeneket. A confirm a tokenből csak olvasással keresi ki a usert, és a beváltásról a zár után dönt. Ellentétes sorrendnél egy átfedő pár egyik kérését a Postgres megszakította volna (500-as hiba, és a resend Redis-kerete is elfogyott volna).
