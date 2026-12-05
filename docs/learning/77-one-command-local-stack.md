# 77: Egyparancsos helyi stack

[Vissza a jegyzetekhez](index.md)

Ticket: `issues/77-one-command-local-stack.md`, commit: még nincs, spec: `docs/specs/new-look-and-local-stack.md`, ADR: nincs.

## Probléma

Aki ki akarja próbálni az alkalmazást, ma `pnpm infra:up`-pal csak az infrastruktúrát kapja meg (Postgres, Redis, NATS), a migrációt, a seedet, a workert és a webet kézzel kell indítania. Kell egy `docker compose -f infra/local/compose.yaml up --build` parancs, amely az egész rendszert elindítja, és nem ütközik a fejlesztői infrastruktúrával.

## Döntés

Egy új Compose fájl (`infra/local/compose.yaml`), amely a már meglévő darabokat rakja össze, nem újakat gyárt:

- **`extends` a gyökér `docker-compose.yml`-ből.** A postgres, redis és nats definíciója (verzió, health check) egy helyen marad. A host portokat `ports: !reset []` törli. A NATS-nál a load-stack mintáját követtük: a konfigot fájlként mountoljuk, mert a gyökér inline `configs` bejegyzése a gyökér projekthez tartozik.
- **Indítási sorrend `depends_on` feltételekkel.** `migrate` vár a `service_healthy` Postgresre, `seed` a `service_completed_successfully` állapotú migrate-re, a `worker` és a `web` a migrate-re, a seedre és az egészséges Redisre (a worker a NATS-ra is). A `service_completed_successfully` jelentése: a one-shot konténer 0-s kóddal kilépett. Ez a "még nem fut a migráció" versenyhelyzetet zárja ki, `sleep` nélkül. A seed idempotens, ezért minden `up` újrafuttathatja.
- **Izoláció.** Saját projektnév (`ticketarena-local`), saját volume-ok, és csak a web publikál portot, `127.0.0.1:${WEB_PORT:-3000}`-ra kötve, így a LAN-ról nem érhető el, és nem ütközik a `pnpm infra:up`-pal.
- **`web-counters` sidecar `network_mode: service:web`-bel.** A `parseServerEnv` sima http-t csak localhostra enged az `UPSTASH_REDIS_REST_URL`-hez. A REST-kompatibilis szolgáltatás ezért a web konténer hálózati névterében fut a 80-as porton, így a web `http://127.0.0.1:80`-on éri el. A komment szerint best effort: nélküle is működik a bolt.

A lényeg: a konfiguráció **az app saját parsere előtt is érvényes**. A `local-stack.test.ts` beolvassa a YAML-t, és a `web` environmentet átadja a `parseServerEnv`-nek, a workerét a `parseWorkerEnv`-nek, a seedét a `parseSeedEnv`-nek.

## Alternatívák

| Alternatíva                                     | Előny                | Hátrány                                                                     | Miért nem itt                                             |
| ----------------------------------------------- | -------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------- |
| A gyökér `docker-compose.yml` bővítése          | Egy fájl             | Összekeveri a tesztinfrát az app stackkel, és ütközik a `pnpm infra:up`-pal | A ticket kimondja: a gyökérfájl nem változik              |
| `sleep` / újrapróbálkozó indítószkript          | Egyszerű             | Törékeny, lassú vagy túl gyors gép esetén hibázik                           | A `depends_on` feltételek determinisztikusak              |
| Infra szolgáltatások másolása `extends` helyett | Nincs `!reset` trükk | Két definíció eltérhet (verzió, health check)                               | Egy igazságforrás kell                                    |
| Plain http engedése a parserben mindenhol       | Nem kell sidecar     | Éles környezetben gyengítené a validációt, és `apps/web` nem változhat      | A sidecar a config-szabályt tiszteletben tartva oldja meg |

## Fogalmak

- **`extends`**: Compose-ban egy szolgáltatás definíciójának átvétele másik fájlból, felülírásokkal.
- **`service_completed_successfully`**: várakozás egy one-shot szolgáltatás sikeres befejezésére.
- **Health check**: a konténer maga jelzi, hogy kész-e (`service_healthy`), nem csak elindult.
- **Compose projekt**: névtér a konténereknek, hálózatoknak és volume-oknak. Más név, más erőforrások.
- **`network_mode: service:web`**: a sidecar a web konténer hálózatát használja, ezért a `localhost` közös.

## Mi romolhat el

- _Seed vagy app indul séma nélkül_: a sorrend-tesztek rögzítik a `depends_on` feltételeket (`start-up order` blokk).
- _Nyitott portok a hálózaton_: a teszt kimondja, hogy csak a `web` publikál, és `127.0.0.1:${WEB_PORT:-3000}:3000` formában.
- _Ütközés a dev infrával_: a teszt a projektnevet és a két volume-ot (`postgres-data`, `nats-data`) ellenőrzi.
- _Compose és parser eltérése_: a `configuration` tesztek a valódi parsereken futnak, így egy hiányzó vagy rossz env a tesztben bukik, nem az `up`-nál.

Ismert korlát: a tesztek a YAML-t olvassák, magát a stacket nem indítják.

Review utókövetés: (1) a teszt `yaml` csomagot importál, ami nincs a függőségek között (phantom dependency, a jegyzet "no dependency changes" szabálya miatt külön döntés kell); (2) a worker tesztje relatív úttal importálja a web `env.js`-ét (cross-app import), ami az app-határokat lazítja. A ticketet a 75-össel párhuzamosan, külön worktree-ben építettük; az `Owns`/`Shared` mezők miatt nem ütköztek (a megosztott fájlok csak a `docs/index.md` és a `docs/operations/index.md`).

## Interjúkérdések

1. **Miért `service_completed_successfully` és nem `sleep`?** Mert a migráció befejezése megfigyelhető esemény, nem idő kérdése. Ha a migrate hibával lép ki, a függő szolgáltatások el sem indulnak.
2. **Hogyan lehet egy Compose fájl "tesztelve" docker nélkül?** A YAML-t parse-oljuk, és az environmentet az app valódi env parserével validáljuk. Ez a drift-et fogja meg, a tényleges futást nem.
3. **Miért kell a sidecar?** A `parseServerEnv` sima http-t csak localhostra enged. A `network_mode: service:web` miatt a REST endpoint a web konténerből localhostként látszik.
4. **Mi a különbség `ports` és a `127.0.0.1:` kötés között?** Port nélkül a szolgáltatás csak a Compose hálózatban érhető el. A `127.0.0.1` előtag csak a saját gépről engedi a hozzáférést, nem az egész hálózatról.
5. **Miért saját projekt és volume?** Hogy a `down --volumes` csak ennek az adatát törölje, és ne a `pnpm infra:up` adatát.
