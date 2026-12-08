import { useLocale, useTranslations } from "next-intl";
import { Badge } from "@/components/ui/badge";
import { formatDateTime } from "@/lib/format";

/**
 * Whether tickets are purchasable yet, judged on the visitor's clock. Only a hint: admission and
 * holds are decided by the server's clock.
 */
export function OnSaleStatus({ onSaleAt }: { readonly onSaleAt: Date }) {
  const onSale = onSaleAt.getTime() <= Date.now();
  const t = useTranslations("Events");
  const locale = useLocale();
  return (
    <span className="flex flex-wrap items-center gap-2 text-muted-foreground text-sm">
      <Badge variant={onSale ? "default" : "secondary"}>
        {onSale ? t("onSaleNow") : t("upcoming")}
      </Badge>
      <span>
        {t.rich("onSaleAt", {
          date: formatDateTime(onSaleAt, locale),
          time: (chunks) => <time dateTime={onSaleAt.toISOString()}>{chunks}</time>,
        })}
      </span>
    </span>
  );
}
