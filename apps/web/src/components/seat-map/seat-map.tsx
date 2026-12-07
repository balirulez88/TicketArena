"use client";

import type { inferRouterOutputs } from "@trpc/server";
import { useLocale, useTranslations } from "next-intl";
import { type KeyboardEvent, useRef } from "react";
import type { Locale } from "@/i18n/routing";
import { formatPrice } from "@/lib/format";
import type { AppRouter } from "@/server/routers/_app";
import { MAX_SELECTED_SEATS, useSeatSelection } from "./seat-selection";

export type SeatMapSeat = inferRouterOutputs<AppRouter>["seats"]["map"]["seats"][number];
export type SeatStatus = SeatMapSeat["status"];

const STATUS_KEY = {
  AVAILABLE: "available",
  HELD: "held",
  IN_CHECKOUT: "inCheckout",
  SOLD: "sold",
} as const satisfies Record<SeatStatus, string>;

type SeatMapTranslator = ReturnType<typeof useTranslations<"SeatMap">>;

type SectionLayout = {
  readonly name: string;
  readonly rows: readonly (readonly SeatMapSeat[])[];
  readonly maxNumber: number;
};

/** Groups seats into sections and rows, keeping the server's order (section, row, number). */
function layoutSections(seats: readonly SeatMapSeat[]): SectionLayout[] {
  const sections = new Map<string, Map<string, SeatMapSeat[]>>();
  for (const seat of seats) {
    const rows = sections.get(seat.section) ?? new Map<string, SeatMapSeat[]>();
    sections.set(seat.section, rows);
    const row = rows.get(seat.row) ?? [];
    rows.set(seat.row, row);
    row.push(seat);
  }
  return [...sections].map(([name, rows]) => {
    const sortedRows = [...rows.values()].map((row) =>
      [...row].sort((a, b) => a.number - b.number),
    );
    const maxNumber = Math.max(...sortedRows.flatMap((row) => row.map((seat) => seat.number)));
    return { name, rows: sortedRows, maxNumber };
  });
}

function seatLabel(seat: SeatMapSeat, t: SeatMapTranslator, locale: Locale): string {
  return t("seatLabel", {
    section: seat.section,
    row: seat.row,
    number: seat.number,
    price: formatPrice(seat.priceMinor, seat.currency, locale),
    status: t(STATUS_KEY[seat.status]),
  });
}

function nearestByNumber(row: readonly SeatMapSeat[], number: number): SeatMapSeat | undefined {
  let nearest: SeatMapSeat | undefined;
  for (const seat of row) {
    if (
      nearest === undefined ||
      Math.abs(seat.number - number) < Math.abs(nearest.number - number)
    ) {
      nearest = seat;
    }
  }
  return nearest;
}

/** The seat an arrow key moves to from `rowIndex`/`seatIndex`; undefined at an edge. */
function neighbour(
  section: SectionLayout,
  rowIndex: number,
  seatIndex: number,
  key: string,
): SeatMapSeat | undefined {
  const row = section.rows[rowIndex] ?? [];
  const current = row[seatIndex];
  if (current === undefined) {
    return undefined;
  }
  switch (key) {
    case "ArrowLeft":
      return row[seatIndex - 1];
    case "ArrowRight":
      return row[seatIndex + 1];
    case "ArrowUp":
      return nearestByNumber(section.rows[rowIndex - 1] ?? [], current.number);
    case "ArrowDown":
      return nearestByNumber(section.rows[rowIndex + 1] ?? [], current.number);
    default:
      return undefined;
  }
}

/** The `data-status` values the seat styles in `globals.css` key their colours and transitions on. */
const STATUS_ATTRIBUTE: Record<SeatStatus, string> = {
  AVAILABLE: "available",
  HELD: "held",
  IN_CHECKOUT: "in-checkout",
  SOLD: "sold",
};

/** "Held" also stands for in-checkout seats: both are drawn alike, only sold seats look final. */
const LEGEND = [
  { label: "legendAvailable", status: "available", selected: false },
  { label: "legendSelected", status: "available", selected: true },
  { label: "legendHeld", status: "held", selected: false },
  { label: "legendSold", status: "sold", selected: false },
] as const;

function SeatLegend() {
  const t = useTranslations("SeatMap");
  return (
    <ul
      aria-label={t("legendLabel")}
      className="flex flex-wrap items-center gap-4 text-muted-foreground text-sm"
    >
      {LEGEND.map((entry) => (
        <li key={entry.label} className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className="seat seat-swatch size-4"
            data-status={entry.status}
            data-selected={entry.selected}
          />
          {t(entry.label)}
        </li>
      ))}
    </ul>
  );
}

/**
 * The event's seats drawn as the venue: a stage marker, then one block per section (a `fieldset`
 * named "Section X") with its rows of seats as native buttons, each placed by its seat number so
 * gaps in a row stay visible. A seat keeps its element when its status changes, so the CSS
 * transitions on `data-status` play and focus stays put. Arrow keys move focus within a section;
 * Tab, Enter and Space work as for any button.
 */
export function SeatMap({ seats }: { readonly seats: readonly SeatMapSeat[] }) {
  const sections = layoutSections(seats);
  const selectedSeatIds = useSeatSelection((state) => state.selectedSeatIds);
  const limitReached = useSeatSelection((state) => state.limitReached);
  const toggleSeat = useSeatSelection((state) => state.toggleSeat);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const t = useTranslations("SeatMap");
  const locale = useLocale();

  function moveFocus(
    event: KeyboardEvent<HTMLButtonElement>,
    section: SectionLayout,
    rowIndex: number,
    seatIndex: number,
  ) {
    const target = neighbour(section, rowIndex, seatIndex, event.key);
    if (event.key.startsWith("Arrow")) {
      // Arrows would otherwise scroll the page while focus stays put.
      event.preventDefault();
    }
    if (target !== undefined) {
      buttons.current.get(target.id)?.focus();
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="text-muted-foreground text-sm">
          {t("selected", { count: selectedSeatIds.length, max: MAX_SELECTED_SEATS })}
          {limitReached && ` ${t("limitReached", { max: MAX_SELECTED_SEATS })}`}
        </p>
        <SeatLegend />
      </div>
      <div className="flex flex-col items-center gap-6 rounded-xl border bg-muted/40 p-4 sm:p-6">
        <div
          aria-hidden="true"
          className="w-full max-w-md rounded-b-[2rem] bg-primary/85 py-2 text-center font-semibold text-primary-foreground text-xs uppercase tracking-[0.3em]"
        >
          {t("stage")}
        </div>
        <div className="flex w-full flex-wrap items-start justify-center gap-6">
          {sections.map((section) => (
            <fieldset
              key={section.name}
              className="flex min-w-0 max-w-full flex-col gap-1.5 overflow-x-auto rounded-xl border bg-card px-4 pt-1 pb-4 text-card-foreground shadow-sm"
            >
              <legend className="px-2 font-medium">{t("section", { name: section.name })}</legend>
              {section.rows.map((row, rowIndex) => {
                const rowName = row[0]?.row ?? "";
                return (
                  <fieldset
                    key={rowName}
                    aria-label={t("row", { row: rowName })}
                    className="flex items-center gap-2"
                  >
                    <span
                      aria-hidden="true"
                      className="w-5 shrink-0 text-right text-muted-foreground text-xs"
                    >
                      {rowName}
                    </span>
                    <div
                      className="grid w-max gap-1"
                      style={{ gridTemplateColumns: `repeat(${section.maxNumber}, 2rem)` }}
                    >
                      {row.map((seat, seatIndex) => {
                        const selected = selectedSeatIds.includes(seat.id);
                        return (
                          <button
                            key={seat.id}
                            ref={(element) => {
                              if (element === null) {
                                buttons.current.delete(seat.id);
                              } else {
                                buttons.current.set(seat.id, element);
                              }
                            }}
                            type="button"
                            aria-label={seatLabel(seat, t, locale)}
                            aria-pressed={selected}
                            aria-disabled={seat.status !== "AVAILABLE" && !selected}
                            data-status={STATUS_ATTRIBUTE[seat.status]}
                            data-selected={selected}
                            className="seat"
                            style={{ gridColumn: seat.number }}
                            onClick={() => toggleSeat(seat)}
                            onKeyDown={(event) => moveFocus(event, section, rowIndex, seatIndex)}
                          >
                            {seat.number}
                          </button>
                        );
                      })}
                    </div>
                  </fieldset>
                );
              })}
            </fieldset>
          ))}
        </div>
      </div>
    </div>
  );
}
