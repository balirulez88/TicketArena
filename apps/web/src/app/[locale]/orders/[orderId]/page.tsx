import { getTranslations } from "next-intl/server";
import { OrderStatus } from "@/components/checkout/order-status";
import { Link } from "@/i18n/navigation";

export default async function OrderRoute({
  params,
}: {
  readonly params: Promise<{ orderId: string }>;
}) {
  const { orderId } = await params;
  const t = await getTranslations("Events");
  return (
    <main className="mx-auto flex max-w-4xl flex-col gap-6 px-4 py-12">
      <Link href="/events" className="text-muted-foreground text-sm hover:underline">
        {t("backToEvents")}
      </Link>
      <OrderStatus orderId={orderId} />
    </main>
  );
}
