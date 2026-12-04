# 74: Az eseményoldal élő seat map-je

[Vissza a jegyzetek indexéhez](index.md)

Ticket: `issues/74-event-page-live-seat-map.md`. Commit: még nincs (a `devflow/run-*` ág working tree-je). Spec: `docs/specs/live-seat-map.md`. ADR: [0027](../adr/0027-live-seat-map-over-server-sent-events.md). A szerveroldalt a [73-as jegyzet](73-live-seat-map-stream.md) írja le; itt csak a böngészőkliens van.

## Probléma

A 73-as ticket után van stream, de az eseményoldal még 3 másodpercenként pollozza a `seats.map`-et. A belépett vevő így késve látja mások foglalását, és minden néző külön adatbázis-olvasást okoz. A stream viszont megszakadhat, elutasíthatják vagy elnémulhat, és ilyenkor a vevő nem veszítheti el a látott székeket, a holdját és a checkoutot.

## Döntés

1. **A stream a `seats.map` cache-ét írja, és a polling csak tartalék** (`use-seat-map-stream.ts`, `event-page.tsx`). A hook minden érvényes térképet `setQueryData`-val a TanStack Query cache-be ír, ezért a `SeatMap` és a `HoldControls` nem tud a streamről. A hook egy `live` jelzést ad vissza: az aktuális kapcsolat első érvényes térképe óta nem ment semmi félre. Amíg `live`, a `refetchInterval`, a `refetchOnWindowFocus` és a `refetchOnReconnect` ki van kapcsolva; különben 3 mp-es polling fut. A `queue.status` heartbeat ettől független marad.
2. **Hibánál polling, saját újranyitással.** Érvénytelen üzenet, elutasítás (a böngésző ilyenkor nem csatlakozik újra), vagy 15 mp csend (a szerver 5 mp-enként küld keep-alive-ot) után a hook lezárja a kapcsolatot, `live = false`, és 10 mp múlva újat nyit. A szerver tervezett zárásakor a böngésző maga csatlakozik újra, ez általában az első poll előtt megtörténik. Belépés nélkül, vagy `EventSource` híján nincs stream, csak polling.
3. **Egy már úton lévő válasz nem írhatja felül az újabb térképet.** Érkezéskor a hook előbb `cancelQueries`-t hív, és csak utána ír (a kommentje szerint a cancel szinkron visszaállítja a cache-t a kérés előtti állapotra, ezért a sorrend számít). Az `endLive` ugyanazzal az adattal ír újra, hogy a stream élete alatt elbukott frissítés hibaüzenete ne jelenjen meg, amikor a polling átveszi a helyét.

**Ismert korlát (csak megjelenítés).** Amíg a stream él, a `seats.map`-et a vevő saját hold, release vagy order művelete után egyszer még beolvassa, hogy a saját változása azonnal látszódjon. Ez a válasz rövid életű állapotot mutathat, amelyet a stream a következő változásig vagy újracsatlakozásig nem javít. A hold sorsáról továbbra is csak a Postgres dönt (ADR 0005).

## Alternatívák

| Alternatíva                                            | Előny                         | Hátrány                                                              | Miért nem itt                                      |
| ------------------------------------------------------ | ----------------------------- | -------------------------------------------------------------------- | -------------------------------------------------- |
| Marad a polling                                        | Egyszerű                      | Terhelés a nézőkkel nő, késés                                        | A ticket célja                                     |
| Csak stream, tartalék nélkül                           | Kevesebb kód                  | Egy hiba után a térkép megáll, a hold-vezérlők elavult adatot kapnak | A spec szerint a hold és a checkout nem veszhet el |
| Külön állapot a stream térképének                      | A stream és a query szétválik | Két igazságforrás a `SeatMap`-ben, kézi összefésülés                 | A cache írása mellett a komponensek változatlanok  |
| Mindig poll, a stream csak invalidál (általános minta) | Egyszerű a helyesség          | A terhelés megmarad                                                  | Nem csökkentené az olvasásokat                     |

## Fogalmak

- **Optimistic cache write**: a szervertől kapott adatot közvetlenül a kliens cache-be írjuk, nem kérdezzük újra.
- **Stale response (out-of-order)**: egy korábban indított kérés később érkezik, mint egy újabb adat. Itt a `cancelQueries` előzi meg.
- **Fallback**: a polling csak addig fut, amíg a stream nem `live`.
- **Liveness timeout**: a keep-alive hiánya (15 mp) jelzi a néma kapcsolatot, mert az `EventSource` ezt magától nem veszi észre.
- **StrictMode cleanup**: az effect takarítása lezárja a kapcsolatot és a timert, így fejlesztői dupla mountnál sem marad árva kapcsolat.

## Mi mehet félre

Tesztek: `queue-and-hold.test.tsx`, "Live seat map" blokk, hamis `EventSource`-szal.

| Hibamód                                                      | Teszt                                                                                                                                               |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Élő streamnél is fut a `seats.map` poll                      | "an admitted buyer sees each update of the stream, and only queue.status is polled"                                                                 |
| Nem belépett látogató streamet nyit                          | "a visitor who is not admitted opens no stream"                                                                                                     |
| Hibánál elvész a térkép, a hold vagy a checkout              | "when the stream $name, polling takes over and the hold stays, until a new connection works" (elutasítás, elvesztés, rossz térkép, nem JSON, csend) |
| Nyitott, de néma kapcsolat leállítja a pollingot             | "a connection that opens but never delivers leaves the polling on"                                                                                  |
| Keep-alive mellett polling indul                             | "keep-alive messages keep the stream live while no seat changes"                                                                                    |
| Elavult poll-válasz felülírja az újabb stream-térképet       | "a seats.map answer already on its way does not replace newer seats"                                                                                |
| Tervezett újracsatlakozás hibaüzenetet vagy pollt okoz       | "a planned reconnect keeps the seats, shows no error and needs no poll"; "seats from the stream replace a failed poll's message"                    |
| Tab- vagy hálózatváltás olvassa a `seats.map`-et             | "returning to the tab or the network does not read seats.map while the stream is live"                                                              |
| Elveszett admission vagy elhagyott oldal után árva kapcsolat | "losing the admission closes the stream for good"; "leaving the page while the stream is $name leaves nothing behind, in StrictMode too"            |
| Két böngészőben nem jelenik meg a hold poll nélkül           | `apps/e2e/tests/seat-map-stream.spec.ts`: "a seat held in one browser shows as held in another over the live stream"                                |

A korlát (saját művelet utáni egyszeri olvasás) tesztje: "the buyer's own hold shows on the map without waiting for the stream".

## Interjúkérdések

1. **Hogyan kezelitek, hogy a stream és a poll ugyanazt a térképet írja?** Mindkettő ugyanazt a query cache bejegyzést írja, a komponensek nem tudják a forrást. Streamüzenet előtt a hook `cancelQueries`-t hív, így a késve érkező poll-válasz nem írja felül.
2. **Mi történik, ha a stream elnémul?** A szerver 5 mp-enként keep-alive-ot küld; 15 mp csend után a kliens lezárja a kapcsolatot, és 3 mp-es polling indul. 10 mp múlva új kapcsolat nyílik, és az első érvényes térkép leállítja a pollingot.
3. **Miért nyitja újra a hook maga a kapcsolatot?** Elutasítás (429, 400, 404, 500) után a böngésző feladja, ezért a hook maga nyit újat. Tervezett zárásnál a böngésző csatlakozik újra magától.
4. **Mi a rendszer ismert korlátja?** A vevő saját hold/release/order műveletei után egyszer még fut egy `seats.map` olvasás, és ez rövid életű állapotot mutathat, amit a stream a következő változásig nem javít. Csak megjelenítés; a seat állapotot a Postgres dönti el.
5. **Hogyan bizonyítjátok, hogy nincs polling?** Az e2e teszt a második böngészőben figyeli a kéréseket, és ha `seats.map` vagy navigáció jön, elbukik. A komponenstesztek számolják a hívásokat fake timerrel.
