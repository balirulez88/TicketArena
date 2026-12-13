import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

// Points next-intl's server APIs (getLocale, getTranslations) at the app's request config.
const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Password hashing (ADR 0032) is a native module: Node loads it at runtime, never the bundler.
  serverExternalPackages: ["@node-rs/argon2"],
  // Vercel's functions run on linux-x64 with glibc. The binary for that platform is traced into the
  // API route explicitly, so a build that did not pick it up from the loader still ships it
  // (deploy-config.test.ts). Globs are relative to this app; the workspace root holds the store.
  outputFileTracingIncludes: {
    "/api/trpc/[trpc]": [
      "../../node_modules/.pnpm/@node-rs+argon2-linux-x64-gnu@*/node_modules/@node-rs/argon2-linux-x64-gnu/*.node",
    ],
  },
};

export default withNextIntl(nextConfig);
