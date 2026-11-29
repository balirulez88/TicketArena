# syntax=docker/dockerfile:1
#
# apps/web as a production Next.js server, for the load-test stack only (infra/load/compose.yaml,
# docs/operations/load-tests.md). Production runs the web app on Vercel (ADR 0013); this image
# exists so k6 measures `next start`, not the dev server. Built from the repository root:
#   docker build -f infra/load/web.Dockerfile .
# BuildKit applies web.Dockerfile.dockerignore next to this file (the root .dockerignore belongs to
# the frozen harness sandbox).

FROM node:24-bookworm-slim

# The version in package.json `packageManager`.
ARG PNPM_VERSION=12.15.0
# Prisma detects the OpenSSL version to pick its engine files; the slim image ships none.
RUN apt-get update \
  && apt-get install --yes --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && npm install --global "pnpm@${PNPM_VERSION}"

WORKDIR /app
COPY . .

ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm install --frozen-lockfile --filter "@ticketarena/web..." \
  && pnpm --filter @ticketarena/db db:generate \
  && pnpm --filter @ticketarena/web build

ENV NODE_ENV=production
USER node
WORKDIR /app/apps/web
EXPOSE 3000
CMD ["node_modules/.bin/next", "start", "--hostname", "0.0.0.0", "--port", "3000"]
