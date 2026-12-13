import { CalendarClock } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { formatEventStart } from "@/lib/format";

/**
 * When the event starts, in its venue's time zone (ADR 0031): the time the doors open, read the
 * same by every visitor wherever they are. The `time` element carries the instant itself.
 */
export function EventStart({
  startsAt,
  timeZone,
}: {
  readonly startsAt: Date;
  readonly timeZone: string;
}) {
  const t = useTranslations("Events");
  const locale = useLocale();
  return (
    <span className="flex items-center gap-1 text-sm">
      <CalendarClock aria-hidden="true" className="size-4" />
      <span>
        {t.rich("startsAt", {
          date: formatEventStart(startsAt, locale, timeZone),
          time: (chunks) => <time dateTime={startsAt.toISOString()}>{chunks}</time>,
        })}
      </span>
    </span>
  );
}
