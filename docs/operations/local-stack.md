# Local stack (one command)

[← Operations](index.md) · [← System map](../index.md)

The whole application in containers on one machine, to click through it as a buyer or an operator
without installing anything but Docker (ticket 77, spec "New look and local stack"). It is not the
development setup: for tests and `pnpm dev` keep using `pnpm infra:up`.

## Start, open, stop

From the repository root, with Docker running:

```bash
docker compose -f infra/local/compose.yaml up --build            # foreground, logs of every service
docker compose -f infra/local/compose.yaml up --build --detach --wait   # or in the background
```

Then open <http://127.0.0.1:3000> (or <http://localhost:3000>). The admin login at `/admin` takes
the throwaway password `local-stack-admin-password`.

The **mock mailbox** is on: <http://127.0.0.1:3000/en/mock-mailbox> lists the emails the worker's
mock Notification service recorded, newest first, with each confirmation email's link (no real
email is sent). Enter the stack's throwaway key `local-stack-mock-mailbox-secret-0123456789abcdef`
once; the page then opens with an httpOnly cookie (the form redirects to a relative address, so
this also works on another `WEB_PORT`). A key is 32 to 256 visible ASCII characters without
spaces, the same for the form and the header. The same list is JSON at `/api/mock-mailbox`
with the key in the `x-mock-mailbox-key` header:

```bash
curl -H "x-mock-mailbox-key: local-stack-mock-mailbox-secret-0123456789abcdef" \
  http://127.0.0.1:3000/api/mock-mailbox
```

| Task                   | Command (prefix `docker compose -f infra/local/compose.yaml`) |
| ---------------------- | ------------------------------------------------------------- |
| Another host port      | `WEB_PORT=3100 … up --build` (the default is 3000)            |
| Follow logs            | `… logs --follow` (or `… logs --follow web worker`)           |
| Stop, keep the data    | `… down` (or Ctrl+C in a foreground `up`)                     |
| Reset, forget the data | `… down --volumes`                                            |

The first `up --build` builds two images (a few minutes); later starts reuse them until the code
changes. A fresh start migrates and seeds again, so after `down --volumes` the demo catalog is back.

## What starts, in which order

`infra/local/compose.yaml` is its own Compose project (`ticketarena-local`), laid out like the
[load-test stack](load-tests.md):

| Service                     | What                                                                                                                                      | Starts when                                            |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `postgres`, `redis`, `nats` | `extends` the services of the root `docker-compose.yml` (same images and health checks), no host ports; NATS reads `infra/nats/nats.conf` | at once                                                |
| `migrate`                   | `prisma migrate deploy` once, from the worker image (`infra/fly/worker/Dockerfile`)                                                       | Postgres is healthy                                    |
| `seed`                      | the worker's `db:seed` once (`src/seed-main.ts`, idempotent), from the worker image                                                       | `migrate` completed                                    |
| `worker`                    | the production worker image, health check on `/health`                                                                                    | `migrate` and `seed` completed, Redis and NATS healthy |
| `web`                       | `next start` from `infra/load/web.Dockerfile`, health check on `/api/trpc/health.check`, the only published port                          | `migrate` and `seed` completed, Redis healthy          |
| `web-counters`              | the booking counters' Upstash-compatible REST endpoint (`hiett/serverless-redis-http`) inside the web container's network                 | `web` started, Redis healthy                           |

The web app's `parseServerEnv` accepts plain http to the counters' endpoint only on localhost, so
`web-counters` shares the web container's network namespace and the web app reaches it on
`http://127.0.0.1:80`. The counters are best effort: if it is down, buying still works.

`apps/worker/src/local-stack.test.ts` pins all of this in the quality gate, and feeds the web
service's environment to the web app's own `parseServerEnv` and the worker's to `parseWorkerEnv`; it
also checks that the web service enables the mock mailbox with its own secret.

## Isolation and secrets

- **No clash with `pnpm infra:up`:** a different project name, its own volumes
  (`ticketarena-local_postgres-data`, `ticketarena-local_nats-data`) and no published port but the
  web app's, bound to `127.0.0.1` only. Both stacks can run at the same time, as long as `WEB_PORT`
  is free (`pnpm dev` also uses 3000: set `WEB_PORT` to run both).
- **Throwaway secrets:** the session, admission, counters and mock mailbox secrets and the admin password in the
  compose file are public values for this disposable, local-only stack. Never use them anywhere
  else; deployed environments get their own ([Deployment](deployment.md)).
