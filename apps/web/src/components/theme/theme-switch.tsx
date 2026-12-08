"use client";

import { type LucideIcon, Monitor, Moon, Sun } from "lucide-react";
import { useTranslations } from "next-intl";
import { useTheme } from "next-themes";
import { useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const CHOICES: readonly { theme: "light" | "dark" | "system"; Icon: LucideIcon }[] = [
  { theme: "light", Icon: Sun },
  { theme: "dark", Icon: Moon },
  { theme: "system", Icon: Monitor },
];

const subscribeNever = () => () => undefined;

/**
 * The stored choice is only known in the browser, so the server renders no button as pressed;
 * marking one before hydration would make the server and client markup disagree.
 */
function useIsClient(): boolean {
  return useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );
}

export function ThemeSwitch() {
  const { theme, setTheme } = useTheme();
  const isClient = useIsClient();
  const t = useTranslations("Theme");

  return (
    <fieldset className="m-0 flex min-w-0 items-center gap-0.5 rounded-md border p-0.5">
      <legend className="sr-only">{t("legend")}</legend>
      {CHOICES.map(({ theme: choice, Icon }) => {
        const label = t(choice);
        const pressed = isClient && theme === choice;
        return (
          <Button
            key={choice}
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            aria-pressed={pressed}
            title={label}
            onClick={() => setTheme(choice)}
            className={cn("size-7", pressed && "bg-accent text-accent-foreground")}
          >
            <Icon aria-hidden="true" />
          </Button>
        );
      })}
    </fieldset>
  );
}
