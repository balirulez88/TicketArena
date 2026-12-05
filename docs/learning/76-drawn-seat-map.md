# 76: Megrajzolt seat map átmenetekkel

[Vissza a jegyzetek indexéhez](index.md)

Ticket: `issues/76-drawn-seat-map.md`. Commit: még nincs. ADR: nincs kapcsolódó. Spec: `docs/specs/new-look-and-local-stack.md`.

## Probléma

A vevő egy sima gombrácsot látott, és ha valaki más lefoglalt egy széket, az élő streamen át a szék egyszerűen átugrott másik színre. A rendszer oldaláról: a térkép már élőben frissült (73, 74), a kinézetnek viszont a 75-ös ticket light/dark tokenjeire kellett épülnie úgy, hogy a kiválasztás szabályai, a billentyűzetes használat és a hozzáférhető nevek ne változzanak.

## Döntés

1. **Rajz CSS-sel, natív gombokkal** (`seat-map.tsx`, `globals.css`). A színpad, a szekcióblokkok és a székek mind a téma tokenjeiből (`--background`, `--muted`, `--primary`) dolgoznak, ezért a dark mode-hoz nem kell külön szabály. A szék továbbra is `<button>`, az `aria-label`, `aria-pressed` és `aria-disabled` változatlan, így a régi tesztek ugyanazt jelentik.
2. **`data-status` és `data-selected` a CSS kapcsa.** A szék elemét a komponens megtartja, amikor a státusza változik, a `.seat` szabály pedig 250 ms-os `transition`-nel vált. `prefers-reduced-motion: reduce` alatt `transition: none`. Mellékhatás: a fókusz is a helyén marad (teszt: "changes its status in place, keeping focus").
3. **Egymásba ágyazott `fieldset`-ek**: "Section X" és benne "Row A". A képernyőolvasó csoportként olvassa, a tesztek `getByRole("group", { name })`-mel keresik.
4. **Ami érintetlen maradt**: a stream hook és a selection store. A stream a `seats.map` cache-be ír (74), a komponens csak a kapott `seats`-t rajzolja, ezért a polling tartalék és a `queue.status` heartbeat nem változott.

Sorrend: a ticket a 75 és 77 után, egymás után futott, és a 75 témájára épül.

## Alternatívák

| Alternatíva                                              | Előny                     | Hátrány                                                     | Miért nem itt                                  |
| -------------------------------------------------------- | ------------------------- | ----------------------------------------------------------- | ---------------------------------------------- |
| `<canvas>` vagy SVG rajz                                 | Szabad forma, nagy helyek | Saját fókusz, billentyűzet, aria kell                       | A natív gomb ingyen adja a szerepet és a nevet |
| Osztályok cseréje JS-ből (`cn(...)`, a korábbi megoldás) | Nincs globális CSS        | A stílus a logikába keveredik, nehéz átmenetet kulcsolni rá | Az attribútum egyetlen, tesztelhető kapcsoló   |
| Animációs könyvtár                                       | Összetett mozgás          | Új függőség, kevésbé egyszerű reduced-motion                | Egy 250 ms-os színváltáshoz a CSS elég         |
| Tailwind `data-[...]` variánsok                          | Minden egy helyen         | Hosszú className, a legenda is ismétel                      | A `.seat` komponensosztály olvashatóbb         |

## Fogalmak

- **`data-*` attribútum**: tetszőleges állapot a DOM-on, amelyre a CSS szelektorral hivatkozhat.
- **CSS transition**: a böngésző két érték közt interpolál, ha egy tulajdonság megváltozik. Csak akkor játszik le, ha az elem ugyanaz marad.
- **`prefers-reduced-motion`**: a felhasználó rendszerszintű kérése kevesebb mozgásra.
- **Fake `EventSource`**: a tesztben a böngésző stream-kapcsolatát (hálózati határ) egy `EventTarget`-ből származó osztály pótolja.
- **TanStack Query notify batching**: a query cache az értesítéseket időzítővel csoportosítja, ezért fake timerekkel egy 0 ms-os léptetés kell a renderhez.

## Mi romolhat el

- **A szék elem újra létrejön és elveszti a fókuszt**: `seat-map.test.tsx` "changes its status in place, keeping focus", és `seat-map-live.test.tsx` `expect(drawnSeat(1)).toBe(seat)`.
- **A stream-frissítés nem látszik, vagy pollingot indít**: `seat-map-live.test.tsx` első teszt: a valódi `EventPage`-en át, hamis `EventSource`-szal ellenőrzi a nevet, a `data-status`-t és az `aria-disabled`-et, a `seats.map` hívások száma nem nő, a `queue.status` pedig 9 s alatt +3.
- **Kiválasztott, közben elvett szék beragad**: mindkét fájlban teszt: még levehető, újra nem választható.
- **Billentyűzet**: "Tab reaches the first seat past the legend, and Space selects…".
- **Csoportosítás és legenda**: "each section is a labelled group…", "a legend explains…".
- **Téma**: az E2E `seat-map-stream.spec.ts` light és dark képet is készít a stream utáni állapotról.

Review follow-upok (nem blokkoltak):

- A `.seat[data-status="available"]:hover` specificitása (0,3,0) nagyobb, mint a `.seat[data-selected="true"]`-é (0,2,0), ezért egy kiválasztott szabad szék fölé víve eltűnik a kiválasztott kinézet.
- A legenda mintái a `.seat` osztályt használják, így a kurzor és a hover is öröklődik, pedig nem interaktívak.
- Az átmenet maga nincs tesztelve (jsdom nem számol CSS-t), csak az attribútum, amelyre épül.

## Interjúkérdések

1. **Miért natív gomb és nem canvas?** A gomb ingyen ad fókuszt, Enter/Space kezelést és szerepet. Itt az `aria-label` és `aria-pressed` megtartása miatt a régi tesztek változtatás nélkül érvényesek maradtak.
2. **Hogyan lesz az élő változásból animáció?** A React ugyanazt az elemet frissíti, mert a `key` a szék `id`-ja. A `data-status` változik, a CSS pedig átmenettel vált. Ha új elem jönne létre, nem lenne mit animálni, és a fókusz is elveszne.
3. **Mit csinál a reduced-motion?** A `@media (prefers-reduced-motion: reduce)` kikapcsolja a `transition`-t, a státusz viszont azonnal változik. A funkció nem függ az animációtól.
4. **Miért kellett `advanceTimersByTimeAsync(0)` a tesztben?** A TanStack Query az értesítéseket időzítővel csoportosítja. Fake timerek mellett a cache-írás nem renderelne, amíg a teszt nem lépteti az órát `act`-ban.
5. **Miért nem nyúltatok a stream hookhoz?** A hook már a cache-be ír, a megjelenítés csak a kapott `seats`-től függ. A viselkedést a komponens fölötti, valódi `EventPage`-es teszt bizonyítja, nem a hook módosítása.
