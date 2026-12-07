"use client";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useTRPC } from "@/trpc/react";

/** Tracer bullet proving the browser -> tRPC -> server path is wired end to end. */
export function ApiStatus() {
  const trpc = useTRPC();
  const health = useQuery(trpc.health.check.queryOptions());
  const t = useTranslations("ApiStatus");

  if (health.isPending) {
    return <p className="text-muted-foreground text-sm">{t("checking")}</p>;
  }
  if (health.isError) {
    return <p className="text-destructive text-sm">{t("unreachable")}</p>;
  }
  return (
    <p className="text-muted-foreground text-sm">{t("status", { status: health.data.status })}</p>
  );
}
