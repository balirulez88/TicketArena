"use client";

import { type LucideIcon, Monitor, Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import { useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const CHOICES: readonly { theme: string; label: string; Icon: LucideIcon }[] = [
  { theme: "light", label: "Light theme", Icon: Sun },
  { theme: "dark", label: "Dark theme", Icon: Moon },
  { theme: "system", label: "System theme", Icon: Monitor },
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

  return (
    <fieldset className="m-0 flex min-w-0 items-center gap-0.5 rounded-md border p-0.5">
      <legend className="sr-only">Theme</legend>
      {CHOICES.map(({ theme: choice, label, Icon }) => {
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
