import { Ticket } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { ThemeProvider } from "@/components/theme/theme-provider";
import { ThemeSwitch } from "@/components/theme/theme-switch";
import { buttonVariants } from "@/components/ui/button";

/**
 * The frame every page shares, rendered once by the root layout: pages render only their own
 * <main>, so the header, footer and theme stay identical across routes.
 */
export function SiteShell({ children }: { readonly children: ReactNode }) {
  return (
    <ThemeProvider>
      <div className="flex min-h-dvh flex-col">
        <SiteHeader />
        <div className="flex-1">{children}</div>
        <SiteFooter />
      </div>
    </ThemeProvider>
  );
}

function SiteHeader() {
  return (
    <header className="sticky top-0 z-10 border-b bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/60">
      <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-4 px-4">
        <Link
          href="/"
          aria-label="TicketArena home"
          className="flex items-center gap-2 font-semibold text-lg tracking-tight"
        >
          <Ticket aria-hidden="true" className="size-5" />
          TicketArena
        </Link>
        <nav aria-label="Main" className="flex items-center gap-2">
          <Link href="/events" className={buttonVariants({ variant: "ghost", size: "sm" })}>
            Events
          </Link>
          <ThemeSwitch />
        </nav>
      </div>
    </header>
  );
}

function SiteFooter() {
  return (
    <footer className="border-t">
      <p className="mx-auto max-w-6xl px-4 py-6 text-muted-foreground text-sm">
        TicketArena: fair ticket sales behind a digital waiting room.
      </p>
    </footer>
  );
}
