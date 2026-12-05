# 77: One-command Docker environment for the whole application

**What to build:** `docker compose -f infra/local/compose.yaml up --build` starts the whole
application locally in containers: Postgres, Redis and NATS (extended from the root
`docker-compose.yml`, as `infra/load/compose.yaml` does), a one-shot migration, a one-shot catalog
seed, the worker and the web app, built from the existing `infra/fly/worker/Dockerfile` and
`infra/load/web.Dockerfile`, in the order and with the health checks of the load-test stack. It is
its own Compose project with its own volumes and publishes only the web app, on
`127.0.0.1:${WEB_PORT:-3000}`, so it never clashes with `pnpm infra:up`. Secrets are throwaway
values for a disposable local stack. The root `Dockerfile` and root `docker-compose.yml` do not
change, no dependency changes, and nothing under `apps/web` changes. A new operations page
describes how to start, open, reset and stop the stack.
Spec: docs/specs/new-look-and-local-stack.md

**Blocked by:** None (can start immediately)

**Owns:** infra/local, apps/worker/src/local-stack.test.ts, docs/operations/local-stack.md

**Shared:** docs/index.md, docs/operations/index.md

**Status:** done

**Completed:** 2026-12-05 on devflow/run-202612051232 (run 202612051232)

- [ ] The local Compose file defines postgres, redis and nats extended from the root `docker-compose.yml` without host ports, plus migrate, seed, worker and web built from the existing worker and web Dockerfiles
- [ ] Startup order is enforced: migrate waits for a healthy Postgres, seed for a completed migrate, and worker and web for a completed migrate and seed and healthy Redis (and NATS for the worker); worker and web have health checks
- [ ] It is a separate Compose project with its own volumes, and only the web app has a host port, bound to 127.0.0.1 and configurable
- [ ] The web app's environment passes the web app's own `parseServerEnv`, and the worker's passes the worker's env parser, with the in-stack service URLs
