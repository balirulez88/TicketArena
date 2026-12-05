import type { Metadata } from "next";
import type { ReactNode } from "react";
import { SiteShell } from "@/components/site/site-shell";
import { TRPCReactProvider } from "@/trpc/react";
import "./globals.css";

export const metadata: Metadata = {
  title: "TicketArena",
  description: "High-traffic ticket booking with a fair digital waiting room.",
};

export default function RootLayout({ children }: { readonly children: ReactNode }) {
  return (
    // next-themes sets the theme class on <html> before React hydrates, so the server's markup
    // cannot know it; the warning is suppressed for this element only, not its children.
    <html lang="en" suppressHydrationWarning>
      <body className="min-h-dvh">
        <TRPCReactProvider>
          <SiteShell>{children}</SiteShell>
        </TRPCReactProvider>
      </body>
    </html>
  );
}
