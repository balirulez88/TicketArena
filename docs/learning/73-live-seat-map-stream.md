# 73: Live seat map stream

[Vissza a jegyzetek indexéhez](index.md)

Ticket: `issues/73-live-seat-map-stream.md`. Commit: még nincs (a `devflow/run-*` ág working tree-je). Spec: `docs/specs/live-seat-map.md`. ADR: [0027](../adr/0027-live-seat-map-over-server-sent-events.md) (összhangban a 0008-cal és a 0013-mal).

## Probléma

A belépett vevő a foglalt székekről csak a következő 3 másodperces `seats.map` pollnál értesül, és minden nyitott eseményoldal külön seat lekérdezést futtat, így az adatbázis terhelése a nézők számával nő. A web app serverless függvényeken fut, amelyek rögzített idő után véget érnek, a workernek pedig nincs publikus címe. A böngészőklienst a 74-es ticket adja; ez a ticket csak a szerveroldalt építi.

## Döntés

1. **Server-sent events (SSE), mindig teljes térkép, replay nélkül** (`apps/web/src/app/api/seat-map/stream/route.ts`, `seat-map-stream.ts`). A kapcsolat az esemény teljes seat map-jével indul (ugyanaz a `readSeatMap`, mint a `seats.map`-nél), majd minden változás új teljes térképet küld. Az újracsatlakozó kliens nem maradhat le semmiről, ezért a szerver nem tárol előzményt és kliensenkénti állapotot. A lassú kliens csak a legfrissebb térképet kapja.
2. **Egy olvasó eseményenként és processzenként** (`seat-map-feed.ts`). Az egy eseményt nézők közös olvasót használnak: két olvasás kezdete legalább 1 mp-re van egymástól, nem fedik egymást, és az utolsó néző távozásakor leállnak. Ez akkor is igaz, ha a nézők kilépnek és újra belépnek. Ha egy olvasás 10 mp alatt nem végez, a nézők kapcsolata lezárul (500, egy naplósor). 60 mp után az olvasást elengedjük, hogy egy elveszett DB-kapcsolat ne blokkolja örökre az eseményt, a késői eredménye pedig már hatástalan.
3. **Korlátos kapcsolat és közös limit.** A szerver 240 mp után maga zár, a route `maxDuration` értéke 300 mp (`deploy-config.test.ts` rögzíti), a böngésző újracsatlakozik. A csatlakozás egy katalóguslekérdezésnek számít (`catalogLimit`), és a limit túllépése 429, még az adatbázis használata előtt. A `vercel.json` `supportsCancellation` beállítása azért kell, hogy az elveszett kliens függvénye leálljon.

Az SSE csak megjelenítés: a hold sorsáról továbbra is kizárólag a Postgres dönt (ADR 0005).

## Alternatívák

| Alternatíva                   | Előny                               | Hátrány                                                                          | Miért nem itt                                                                     |
| ----------------------------- | ----------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Marad a polling               | Legegyszerűbb                       | A terhelés a nézőkkel nő, a változás akár 3 mp-et késik                          | Ez a ticket problémája                                                            |
| Redis/NATS értesítés          | Kevesebb olvasás, ha nincs változás | Minden írónak publikálnia kell, egy elveszett üzenet hibás térképet hagy         | A web app ma nem éri el a brokert, és az ADR 0013 nem enged új publikus végpontot |
| Postgres `LISTEN`/`NOTIFY`    | Nincs időzített olvasás             | Processzenként tartós session kell, amit a Neon tranzakciós poolere nem ad (ADR) | A deployment nem támogatja                                                        |
| WebSocket / push szolgáltatás | Kétirányú                           | Kétirányú forgalom, amire nincs szükség, vagy új publikus szolgáltatás           | Az ADR 0013 ellen szólna                                                          |
| Csak a változott székek       | Kisebb üzenetek                     | A kliens nem hagyhat ki egyet sem, így kell előzmény                             | Később bevezethető, ha a térképek nagyra nőnek (ADR)                              |

## Fogalmak

- **Server-sent events (SSE)**: egyirányú, nyitva tartott HTTP válasz, amelyen a szerver eseményeket küld. A böngésző `EventSource` objektuma magától újracsatlakozik, ha a kapcsolat megszakad.
- **Fan-out / közös olvasó**: sok néző egy közös adatbázis-olvasást használ, így a terhelés az eseményektől függ, nem a nézők számától.
- **Keep-alive**: ritka üzenet, hogy a kliens észrevegye a néma kapcsolatot. Itt `data: {}` van benne, mert az `EventSource` az adat nélküli eseményt eldobja.
- **Backpressure**: a lassú fogyasztó nem kap halmozódó üzenetsort; itt egyetlen sorban álló üzenet lehet, és kimarad a közbülső térkép.
- **Idempotens újracsatlakozás**: a teljes térkép miatt az újracsatlakozás nem igényel replay-t.

## Mi mehet félre

| Hibamód                                                                        | Teszt (`seat-map-stream.test.ts`, ha nincs más megadva)                                                                       |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| A stream térképe eltér a `seats.map`-étől                                      | "first receives the full seat map..."; `route.test.ts`: "the stream sends what seats.map returns..."                          |
| Hibás vagy ismeretlen eseményazonosító eléri az adatbázist                     | "with a malformed event id is refused...", "of an unknown event is refused" (400, 404)                                        |
| A változás 2 mp-nél később ér el egy nézőhöz                                   | "reaches every open connection within 2 seconds, and so does freeing the seat"                                                |
| Változás nélkül is térkép megy, vagy a keep-alive adat nélkül elveszik         | "is the only reason for a seat map: otherwise only keep-alives are sent"                                                      |
| A nézők száma szorozza az olvasásokat, vagy az olvasók átfedik egymást         | "share one read per interval, and the reads stop...", "never cause overlapping reads..."                                      |
| Ki-be lépéssel kikerülhető az 1 mp-es korlát                                   | "cannot cause more reads by leaving and rejoining, and never get an earlier map"                                              |
| Az utolsó néző után ott marad egy olvasó                                       | "leave no reader behind when they disconnect before or during the first read"; "leave through the request's abort signal too" |
| A kapcsolat nem zár le a platform határa előtt                                 | "after its lifetime, and stops reading"; `deploy-config.test.ts`: "closes its connections before Vercel's time limit"         |
| Hibás vagy beragadt olvasás lefagyasztja az eseményt vagy összeomlik a process | "when a read fails, then refuses new ones...", "when a read hangs...", "a read that never settles..."                         |
| A limit fölötti kliens használja az adatbázist                                 | "connecting counts as a catalog query: above the limit it is refused before the database" (429, `Retry-After`)                |
| Az elveszett kliens függvénye nem áll le Vercelen                              | `deploy-config.test.ts`: `supportsCancellation` csak erre a route-ra. Éles ellenőrzés az első deployig nincs (deployment.md)  |

## Interjúkérdések

1. **Miért SSE, és nem WebSocket vagy polling?** Csak szerver-kliens irányú forgalom kell, az SSE sima HTTP, és az `EventSource` magától újracsatlakozik. A polling terhelése a nézőkkel nő, a WebSocket kétirányú, felesleges képességet hozna.
2. **Miért teljes térkép replay helyett?** Az újracsatlakozó kliens így nem maradhat le semmiről, és a szerver nem tárol állapotot kliensenként. Az ára az üzenetméret; csak a változott székek küldése később bevezethető (ADR 0027).
3. **Hogyan lesz a terhelés független a nézőktől?** A `seat-map-feed.ts` eseményenként és processzenként egy olvasót tart, legfeljebb másodpercenként egy, nem átfedő olvasással, amely az utolsó néző után leáll. A terhelés így az nézett események és a szerverpéldányok számától függ.
4. **Miért nem Postgres `LISTEN`/`NOTIFY`?** Processzenként tartós sessiont igényel, amit a Neon tranzakciós poolere nem biztosít. Ezt az ADR mondja ki; általános ismeret, hogy a tranzakciós pooler nem tartja meg a sessiont.
5. **Mi történik, ha az adatbázis-olvasás beragad?** 10 mp után a nézők kapcsolata lezárul és egyszer naplózzuk. A beragadt olvasás nem szakítható meg, ezért 60 mp-ig az esemény új kapcsolatai 500-at kapnak, utána új olvasó indul, és a régi késői eredménye hatástalan. Így percenként és eseményenként legfeljebb egy beragadt lekérdezés halmozódhat a poolon.
