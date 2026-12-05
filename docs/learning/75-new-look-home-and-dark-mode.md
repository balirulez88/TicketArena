# 75: Új megjelenés: home oldal, event card, közös shell, dark mode

[Vissza a jegyzetek indexéhez](index.md)

Ticket: `issues/75-new-look-home-and-dark-mode.md`. Commit: még nincs. ADR: nincs kapcsolódó. Spec: `docs/specs/new-look-and-local-stack.md`.

## Probléma

A látogató a főoldalon csak egy linket látott, az oldalaknak nem volt közös fejléce, és nem lehetett sötét témát választani. A rendszer oldaláról: a `.dark` tokenek már megvoltak a `globals.css`-ben, de semmi nem kapcsolta be őket. A dark mode-nak úgy kell működnie, hogy újratöltéskor ne villanjon fel a rossz téma.

## Döntés

1. **`next-themes`, `class` stratégia** (`components/theme/theme-provider.tsx`). A `dark` osztály a `<html>`-re kerül, ezt választják a meglévő `.dark` tokenek. Alapértelmezés a rendszerbeállítás, a választás a `localStorage`-ban él. A no-flash script az, amit a next-themes inline `<script>`-je tesz: a böngésző festése előtt beállítja az osztályt. Emiatt a `<html>`-en `suppressHydrationWarning` van (`layout.tsx`): a szerver nem tudhatja az osztályt, ezért a figyelmeztetés csak ezen az elemen, a gyerekein nem némul el.
2. **Hydration mismatch elkerülése a kapcsolóban** (`theme-switch.tsx`). A tárolt téma csak a böngészőben ismert, ezért a szerver egyik gombot sem rendeli `aria-pressed`-nek. A `useSyncExternalStore` szerveroldali snapshotja `false`, kliensoldali `true`, így a nyomott állapot csak hydration után jelenik meg. Ezt külön teszt nem bizonyítja közvetlenül, a viselkedést a `theme.test.tsx` fedi.
3. **Kiemelt esemény szabálya kliensoldalon** (`featured-events.tsx`, `pickFeatured`). Az `events.list` válaszából dől el: először a már elindult értékesítések (a legutóbb indult elöl), aztán a következő indulók, legfeljebb három. Nincs új séma- vagy API-mező. Ára: a látogató órája dönt, ahogy az on-sale státusznál is, tehát csak jelzés, nem jogosultság.
4. **Egy `EventCard`** (`events/event-card.tsx`) a home és a `/events` közös kártyája, így a két nézet nem térhet el. A közös keret a root layoutban lévő `SiteShell`, az oldalak csak a saját `<main>`-jüket rendereljék.

A ticket párhuzamosan épült a 77-essel (Owns/Shared fájllisták). Csak ez a ticket nyúlhatott a függőségekhez és a lockfile-hoz, ezért nem lett merge-konfliktus a `pnpm-lock.yaml`-on. Ez volt a második integrált ticket.

## Alternatívák

| Alternatíva                               | Előny                         | Hátrány                                                                             | Miért nem itt                                        |
| ----------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Saját `localStorage` + `useEffect` téma   | Nincs új függőség             | Villanás: az effekt a festés után fut, kézzel kell megírni a scriptet               | A next-themes pont a no-flash scriptet adja          |
| `featured` mező a katalógusban            | A szerver dönt, szerkeszthető | Séma, migráció, admin felület                                                       | A ticket tiltja a séma-változást, a szabály egyszerű |
| Szerveroldali kiemelés (server component) | Nincs betöltési állapot       | A szerver órája dönt, a cache-elés bonyolultabb, a lista amúgy is kliens lekérdezés | A meglévő `events.list` + TanStack Query minta marad |
| Shell oldalanként                         | Oldalanként testreszabható    | Duplikáció, elcsúszó fejlécek                                                       | A root layout egyszer rendereli                      |

## Fogalmak

- **Hydration mismatch**: a szerver HTML-je eltér attól, amit a kliens első renderje ad. React figyelmeztet, és hibás DOM maradhat.
- **`suppressHydrationWarning`**: egy elemre kikapcsolja ezt a figyelmeztetést, egy szinten, nem rekurzívan.
- **Class strategy**: a téma CSS osztályként él a gyökéren, a tokenek `.dark` szelektorral váltanak.
- **`useSyncExternalStore`**: külső értékre iratkozik; külön szerver- és kliens-snapshottal a hydration-biztos "kliens vagyok már" jelzés.
- **Derived data**: a kiemelés nem tárolt adat, hanem a listából számolt.

## Mi romolhat el

- **Rossz téma az újratöltés után**: `theme.test.tsx` "the choice survives a reload, even against the system preference", és az E2E `home.spec.ts` (reload után is `dark`). Az igazi no-flash (festés előtti) viselkedést jsdom nem méri, azt a screenshot és az inline script adja.
- **Rendszerbeállítás figyelmen kívül hagyása**: `theme.test.tsx` "without a choice the system preference applies" és a "system again" teszt.
- **Rossz kiemelési sorrend vagy több mint három**: `home.test.tsx` első két teszt (idő fake-elve, `vi.setSystemTime`).
- **Üres lista**: `home.test.tsx` "with no events…", a "All events" link megmarad.
- **Kártya eltérés a két nézet közt**: `events.test.tsx` "renders every event as an event card".
- **Shell sorrend**: `site.test.tsx` (header, main, footer sorrend).

Review follow-upok: a hamis tRPC kliens felállása duplikált a tesztekben (`home.test.tsx` és `events.test.tsx`), és a fejléc/lábléc E2E-ben csak a home oldalon bizonyított, a többi oldalon csak a shell egységteszt fedi.

## Interjúkérdések

1. **Miért nem villan a téma újratöltéskor?** A next-themes inline scriptje a festés előtt a `<html>`-re teszi a `dark` osztályt a `localStorage` vagy a rendszerbeállítás alapján. Egy `useEffect` csak a festés után futna.
2. **Mit csinál a `suppressHydrationWarning`, és miért csak a `<html>`-en?** A script módosítja az elem osztályát, amit a szerver nem tudott. A gyerekeknél a figyelmeztetés hasznos hibajelző marad.
3. **Hogyan kerülted el a mismatch-et a kapcsolóban?** A szerver és az első kliens-render is "semmi sincs nyomva"; a `useSyncExternalStore` kliens-snapshotja után jelenik meg a tényleges állapot.
4. **Miért kliensoldali a kiemelés szabálya?** Nem kell séma, az `events.list` már mindent tartalmaz. Cserébe a látogató órája számít, ami itt elfogadható, mert csak megjelenítési jelzés.
5. **Hogyan kezeltétek a párhuzamos ticketeket?** Az Owns/Shared listák megmondják, ki melyik fájlt írhatja. A függőségeket és a lockfile-t csak a 75-ös érintheti, így a 77-essel nem ütköztek.
