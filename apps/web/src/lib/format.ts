import type { Locale } from "@/i18n/routing";

/**
 * Formats an amount in minor units (cents) using the currency's own number of minor digits, in the
 * page's locale. The amount and currency are the event's own: only how they read changes.
 */
export function formatPrice(priceMinor: number, currency: string, locale: Locale = "en"): string {
  const format = new Intl.NumberFormat(locale, { style: "currency", currency });
  const minorDigits = format.resolvedOptions().maximumFractionDigits ?? 2;
  return format.format(priceMinor / 10 ** minorDigits);
}

/**
 * A date and time in the page's locale. Without `timeZone` it is the environment's (the visitor's
 * browser), as the pages have always shown it.
 */
export function formatDateTime(date: Date, locale: Locale = "en", timeZone?: string): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  }).format(date);
}

/**
 * When an event starts, in its venue's time zone with the zone's abbreviation (ADR 0031), in the
 * page's locale. The zone is always the venue's, never the server's or the browser's, so the time
 * shown is the time the doors open wherever the page is rendered.
 */
export function formatEventStart(startsAt: Date, locale: Locale, timeZone: string): string {
  // `dateStyle`/`timeStyle` cannot be combined with `timeZoneName`, so the parts are named.
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone,
    timeZoneName: "short",
  }).format(startsAt);
}

/**
 * A duration for the admin dashboard: tenths of a second below a minute, then minutes and seconds,
 * then hours and minutes.
 */
export function formatDuration(ms: number): string {
  if (ms < 60_000) {
    return `${(ms / 1000).toFixed(1)} s`;
  }
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) {
    return `${minutes} min ${totalSeconds % 60} s`;
  }
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
