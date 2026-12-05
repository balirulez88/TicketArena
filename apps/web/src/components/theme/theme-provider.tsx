"use client";

import { ThemeProvider as NextThemesProvider } from "next-themes";
import type { ReactNode } from "react";

/**
 * The `class` strategy puts `dark` on <html>, which is what the `.dark` tokens and the `dark`
 * custom variant in globals.css select on. Without a stored choice the system setting applies.
 * next-themes stores the choice in localStorage and sets the class from an inline script before
 * the page paints, so a reload never flashes the wrong theme.
 */
export function ThemeProvider({ children }: { readonly children: ReactNode }) {
  return (
    <NextThemesProvider attribute="class" defaultTheme="system" enableSystem>
      {children}
    </NextThemesProvider>
  );
}
