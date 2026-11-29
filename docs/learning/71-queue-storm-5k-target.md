# 71: Queue storm 5 000 VU-n

Ticket: `issues/71-queue-storm-5k-target.md`; commit: még nincs; ADR: 0026 (javasolt, részben felváltja a 0008-at), 0008, 0010, 0013; eredmények: `docs/operations/load-tests.md`.

## Probléma

A 39-es ticket 5 000 virtuális felhasználónál (VU) **FAILED** storm-ot rögzített egyetlen web process mellett: 32 % 5xx, 31 % transport hiba, és két tick 997–999 ms különbséggel 19 admissiont adott egy csúszó másodpercben `admitRate` 10 mellett. Az ok nem volt megmagyarázva, a report pedig csak az élő admitted halmazt látta, így a közben felszabadult vagy reapelt admissionök kiestek a mérésből.

## Döntés

1. **Szigorú, csúszó egy másodperces ablak a token bucket helyett** (ADR 0026, `queue-scripts.ts` `ADMIT_SCRIPT`). Egy tick annyit admittál, amennyi `admitRate` mínusz az utolsó 1 000 ms-ban már megadott admissionök száma. Mivel ez ugyanabban az atomi Lua scriptben van, amely a sort és a slotokat is írja, a határ konstrukció szerint igaz: két, egy másodpercnél közelebbi tick együtt sem admittálhat `admitRate`-nél többet, több worker mellett sem.
2. **Admission log.** A script minden admissiont egy ZSET-be (`jti → admittedAt`) is felír, és 30 percig megtartja, akkor is, ha a slot közben felszabadul. Az ablak ebből számol, a storm report pedig ebből ítél, így a teljes előzményt látja (`admissions` és `liveAdmissions` külön mező).
3. **Skálázás, nem hangolás.** A hibákat mérés szerint a web process saját event loopja okozta (lásd lent), ezért a storm alapértelmezésben 6 web process fut egy HAProxy mögött, processenként legfeljebb 32 egyidejű kéréssel (`infra/load/haproxy.cfg`). A 4. futás (`run.sh queue-storm` alapértelmezéssel) exit 0: 0 5xx, 0 transport hiba, 0 pozíció-regresszió, `maxInAnySecond` 10.

A mérés oka: a Redis 6–8 % CPU-n állt, de a web event loop akár 3,8 s-ra megakadt. Emiatt a Redis parancs 1 s-os timeoutja lejárt, a kliens újrakapcsolódott, és a 2 s-os connect timeout alatt minden hívás elbukott (503). A 500-asok a `pg` pool timeoutjai a `queue.join`-ban, a dial timeoutok a tele accept queue miatt voltak.

## Alternatívák

| Alternatíva                                      | Előny               | Hátrány                                             | Miért nem itt                                       |
| ------------------------------------------------ | ------------------- | --------------------------------------------------- | --------------------------------------------------- |
| Bucket marad, mellé ablak                        | kevés változás      | a bucket sosem döntene, holt állapot minden tickben | az ablak szigorúbb, mint a bucket                   |
| Tickek közt legalább 1 000 ms a workerben        | nincs séma-változás | csak egy worker, pontos időzítő esetén igaz         | a határnak a megosztott atomi scriptben kell lennie |
| Előzmény logból vagy pollingból                  | nincs új kulcs      | kimaradhat vagy duplán számolhat                    | a script írja, ahol az admission történik           |
| Több web process korlát nélkül (nginx, 2. futás) | egyszerű            | processenként ~3 000 kérés, 2,7 % 5xx, 589 timeout  | a loop így is megakad                               |
| Event loop vagy timeout hangolása                | nincs új topológia  | elfedi az okot, mérés nélkül találgatás             | az ok mért, a terhelést kell korlátozni             |

## Fogalmak

- **Sliding window**: a határ bármely 1 s-os intervallumra igaz, nem csak a tick-határokra. A token bucket `admitRate × (1 + s)`-t enged egy `s` hosszú szakaszra.
- **Atomi Lua script**: Redisben egy script megszakítás nélkül fut, ezért az olvasás és az írás nem versenyezhet.
- **Event loop lag**: a Node egy szálon fut, és ha elfoglalt, a már megérkezett válaszok és az új kapcsolatok is várnak.
- **Concurrency limit per instance**: a Vercel instance-onként korlátoz, a HAProxy ezt utánozza, a többi kérés az entry sorában vár.
- **Accept queue overflow**: a kernel eldobja az új kapcsolatot, ha a process nem fogadja el elég gyorsan (`ListenOverflows`).

## Mi mehet félre

- **19 admission egy másodpercben.** Ezt az ablak zárja ki, `queue-store-contract.ts` és `queue-service.test.ts` bizonyítja, szabályozott órával. Ugyanitt: a visszalépő óra nem admittál többet.
- **Reapelt admission kiesik a mérésből.** A `report.test.ts` bizonyítja, hogy az élő halmazból eltávolított admission is számít.
- **A log summary nélkül nem derül ki az ok.** A `run-script.test.ts` bizonyítja, hogy a storm futás megírja.
- **Költség:** egy korai tick utáni tick semmit sem admittál, ezért az átlag valamivel `admitRate` alatt marad (a 4. futásban 9,81 per s). Ezt a `meanPerSecond` mutatja.
- **Korlát, amit nem szabad elhallgatni:** a siker az entry sorából jön, a medián kérés 8 s, a p99 kb. 10 s. Egy gépen fut minden, k6 is, ezért a szám ennek a gépnek szól, nem a produkciós kapacitásnak (`Known limits` a docsban).

## Interjúkérdések

1. **Miért nem elég a token bucket?** A bucket burst-öt enged: két, 1 s-nál közelebbi tick együtt akár 2× `admitRate`-et. A mért 10 + 9 pont ez volt, miközben a bucket "tartott". A spec szigorú olvasata csúszó ablakot kér.
2. **Miért a scriptben van az ablak, és nem a workerben?** Több worker vagy egy lassú tick utáni gyors tick átfedhet. Csak a megosztott, atomi script lát minden admissiont egyszerre.
3. **Hogyan derült ki, hogy nem a Redis a szűk keresztmetszet?** A log summary 18 878 `RedisUnavailableError`-t mutatott, miközben a Redis 6–8 % CPU-n volt, a web event loop pedig 2,8–3,8 s-ot késett. Az ok a loop megakadása, a Redis timeout csak a tünet.
4. **Miért nem javított a puszta skálázás (2. futás)?** Az nginx minden kérést továbbadott, processenként ~3 000 folyamatban lévő kéréssel, így a loopok tovább akadtak. A 32-es processenkénti korlát (3. és 4. futás) szüntette meg a hibát, a várakozás az entry sorába költözött.
5. **Mit bizonyít a sikeres futás, és mit nem?** Azt, hogy a rendszer ezen a topológián hibátlan, és az admission szigorúan korlátos az összes admissionre. Azt nem, hogy mennyi a produkciós kapacitás, mert egy gép, és a késleltetés nagy.
