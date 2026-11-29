# 39: Terheléses tesztek (k6)

Ticket: `issues/39-load-tests.md`; commit: még nincs; ADR: 0004 (`sync_interval: always`, „a k6 méri”), 0010 (a terheléses teszt a gate-en kívül fut), 0013 (helyben, Compose ellen); eredmények: `docs/operations/load-tests.md`.

## Probléma

A spec három állítást kér bizonyítani: a queue storm alatt az admission nem lépi túl az `admitRate`-et, nincs 5xx, és a refresh megtartja a pozíciót; a hot seat alatt nincs oversell; és meg kell mérni, mennyibe kerül a relaynek a NATS `sync_interval: always`. A web app és a worker eddig nem futott Compose-ban, a k6 pedig csak a hivatalos Docker image-ből futhat.

## Döntés

1. **Külön Compose projekt** (`infra/load/compose.yaml`, `ticketarena-load`): saját volume-ok, nincs host port, az infrastruktúra `extends`-szel a `docker-compose.yml`-ből jön. A `pnpm infra:up` és a gate változatlan, a terheléses stack nem ütközik vele.
2. **A tárolók döntenek, nem a k6.** A `loadtest storm-report` a Redis admitted halmazából olvassa ki az admission időpontokat (a `jti` pontszáma `admittedAt + 30 min`). A `loadtest hot-seat-report` Postgresből ellenőrzi az oversellt: egy szék nem lehet két élő orderen, és minden `SOLD` szék pontosan egy `CONFIRMED` orderen van. A k6 csak a terhelést és a válaszokat számolja.
3. **Két olvasat az admitRate-re.** A szigorú olvasat (bármely csúszó egy másodpercben ≤ `admitRate`) és a token bucket saját korlátja (burst + rate × eltelt idő) külön mező. A mérés ugyanis megmutatta, hogy a kettő eltér.
4. **Relay publish step** a `publishedAt` bélyegekből: a relay egy tick sorait egymás után publikálja, utána 250 ms-ot alszik. Ezért a 250 ms-nál közelebbi két bélyeg különbsége egy sor lépése (PubAck plusz `UPDATE`). Így a fsync költsége kódváltoztatás nélkül mérhető.
5. **Churn a hot seatben:** az első 40 s-ban a nyertes azonnal elengedi a holdot. Így 10 szék is elég holdot és outbox sort termel a méréshez, utána a nyertesek vásárolnak.

## Alternatívák

| Alternatíva                                       | Előny                     | Hátrány                                                   | Miért nem itt                            |
| ------------------------------------------------- | ------------------------- | --------------------------------------------------------- | ---------------------------------------- |
| k6 számolja az admissiont a pollokból             | nincs külön report        | 3 s-os poll felbontás, a k6 hibája elfedheti a rendszerét | a tárolóból olvasott érték megbízhatóbb  |
| Időzítő mérés a relay kódjában                    | pontos PubAck latencia    | production kód és log változik egy méréshez               | a `publishedAt` különbségek elegendők    |
| Web és worker a hoston, csak az infra Compose-ban | gyorsabb build            | nem reprodukálható, nem „Compose ellen” fut               | a ticket Compose stacket kér             |
| Admission token hamisítása a k6-ban               | nincs queue a hot seatben | megkerüli a valódi admission utat                         | lezárt queue: valódi, azonnali admission |

## Fogalmak

- **Token bucket burst-tel**: legfeljebb `admitRate` token, másodpercenként `admitRate` utántöltés. Bármely T hosszú ablakban legfeljebb `admitRate + admitRate × T` admission lehet, egy tickben legfeljebb `admitRate`.
- **Nearest-rank percentilis**: a p99 egy ténylegesen mért érték, nem interpoláció.
- **Kapacitáshatár vs hiba**: egy Node folyamat túlterhelve késve dolgozza fel a Redis válaszokat. Ilyenkor a 1 s-os command timeout `SERVICE_UNAVAILABLE`-t ad, pedig a Redis maga terheletlen.

## Mi romolhat el

- **A szigorú admitRate olvasat elbukik**: két tick 997–999 ms-ra került egymástól (a Node timer egy ms-mal korábban sül el), így egy másodpercbe 10 + 9 = 19 admission esett. A bucket korlátja tartott (excess 0). `report.test.ts`: „fails when two ticks inside one second…”, és „fails the token bucket when admissions outrun burst plus refill”.
- **Hamis oversell vagy elfedett oversell**: `report.test.ts` „reports a seat in two live orders and a sold seat without its confirmed order”. A lemondott order nem oversell („finds no oversell…”).
- **A run állapota szivárog**: minden run új eventeket kap (`fixture.test.ts`), és a stack `down --volumes`-szal törlődik.
- **Mért eredmény**: az 5 000 VU-s storm egy web folyamaton **elbukott** (32 % 5xx, 31 % transport hiba), 500 VU-n átment. A hot seat négy runban sem oversellelt. Pool timeoutok a booking runneren kívül 500-at adnak, és egy elbukott release 10 percre foglalva hagyja a széket.

## Interjúkérdések

1. **Miért nem a k6 számai döntenek az oversellről?** Mert a k6 csak azt látja, mit válaszolt a szerver. Az oversell az adatbázis állapota: két élő order egy széken, vagy `SOLD` szék megerősített order nélkül.
2. **Elbukott-e az admitRate?** A szigorú olvasat szerint igen (19 egy másodpercben). A token bucket szerződése szerint nem: tickenként ≤ 10, az átlag ≤ 10/s, a burst + utántöltés korlát tart. Mindkettőt rögzítjük, és nem csúsztatjuk el a mércét utólag.
3. **Mit mér a publish step, és mit nem?** Egy sor PubAck-jét plusz az `UPDATE`-et egy tickben. A relay telítettségét nem méri, mert a hot seat terhelése mellett a relay sosem maradt le.
4. **Miért nem jelent az 5 000 VU-s bukás production hibát?** Egy gépen fut minden, egy `next start` folyamattal, a Vercel viszont horizontálisan skáláz. A mérés ennek az egy folyamatnak a határát mutatja (kb. 180–320 req/s). Ez kapacitásadat, nem helyességi hiba.
