# Logical restore rehearsal on staging

[← Operations](index.md)

**Status: planned. Nothing below has been created.** The resources and the spending limit need the
maintainer's agreement first.

A one-day rehearsal of
[Taking the apps off the database for a logical restore](deployment.md#taking-the-apps-off-the-database-for-a-logical-restore)
on real Neon, Vercel, Fly.io and GitHub, because that runbook has only been tested on a local
Postgres and with stubbed CLIs. It does not cover point-in-time restore: that is ticket 94 and is
not supported until it is closed.

## What it has to prove

Each row is an assumption the runbook marks as not verified. The rehearsal records what was seen,
and the runbook is corrected where it was wrong.

| #   | Assumption                                                                                                           | Shown by                                                                      |
| --- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 1   | The Neon console shows the endpoint host and database name the records need                                          | choosing both records from the console                                        |
| 2   | Resetting a role's password and restarting the compute drops direct and pooled clients                               | an idle client held open on each endpoint before the reset                    |
| 3   | Neon refuses the old password with one of the two messages the block accepts, on both endpoints                      | `STEP='old-password'`                                                         |
| 4   | `pg_dump` and `pg_restore` work through the record-bound block with `sslmode=verify-full`                            | `STEP='dump'`, then `STEP='restore'`, and equal row counts per table          |
| 5   | Neon passes `application_name` on to Postgres                                                                        | the session query after the worker's start                                    |
| 6   | `fly secrets deploy` on a stopped machine: does it start it?                                                         | `fly machine status` right after it                                           |
| 7   | `fly secrets import --stage` adds no release, `fly secrets deploy` adds one                                          | `fly releases` before and after each                                          |
| 8   | `/health` can be read on the machine with `fly ssh console`                                                          | the runbook's own command                                                     |
| 9   | A deployment without `DATABASE_URL` answers with an error and opens no connection                                    | requests during the outage, and `pg_stat_activity`                            |
| 10  | `vercel env add --force` replaces the variable, and the project link check passes                                    | step 2 of "Bring them back"                                                   |
| 11  | Whether a run of a disabled workflow can be re-run                                                                   | one `gh run rerun` before the freeze is relied on, while nothing is taken off |
| 12  | argon2 loads on Vercel, and password reset, password change and sign out everywhere work before and after the switch | the test account, in a browser                                                |

There is no mail provider, and no deployment may enable the mock mailbox. The operator reads the
confirmation and reset links of the invented accounts from the staging database instead, through the
record-bound block with `STEP='session'`:

```sql
SELECT "createdAt", "eventType", payload #>> '{payload,email}' AS email, payload #>> '{payload,link}' AS link FROM "identity"."outbox_events" WHERE "eventType" IN ('user.verification_requested', 'user.password_reset_requested') ORDER BY "createdAt" DESC LIMIT 10;
```

Each link is opened on the staging site as its recipient would open it. A link carries a usable
token, so it goes into no record and no chat.

## Resources

All of them are new, hold only the seeded demo catalog and invented accounts, and are deleted at the
end. Region: Frankfurt.

| Resource                               | Size                                                                          | Why this one                                                                                                                                                           |
| -------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Neon project `ticketarena-staging`     | Free plan, Postgres 17, compute fixed at 0.25 CU                              | the old cluster                                                                                                                                                        |
| Neon project `ticketarena-staging-new` | the same                                                                      | the new cluster. A second project rather than a branch: a branch starts as a copy of the old data and shares its project, so it would not show a move to a new cluster |
| Upstash Redis database                 | Free plan                                                                     | the account may hold only one free database                                                                                                                            |
| Fly app `ticketarena-nats`             | shared-cpu-1x 256 MB, 1 GB volume                                             | as `infra/fly/nats/fly.toml`                                                                                                                                           |
| Fly app `ticketarena-worker`           | shared-cpu-1x 512 MB                                                          | as `infra/fly/worker/fly.toml`                                                                                                                                         |
| Vercel project `ticketarena-staging`   | Hobby plan                                                                    | its own **Production** environment is used, not a Preview: the runbook's commands are `--prod`, and a Preview would test other commands                                |
| GitHub Codespace on this repository    | 2 cores                                                                       | the dump refuses Windows and WSL by design, and the maintainer's machine is Windows. If its kernel or ACLs make the block refuse, stop and choose another native Linux |
| GitHub Actions secrets                 | the five of the [setup runbook](deployment.md#one-time-setup-runbook), step 7 | step 3 of "Bring them back" and the freeze need a Deploy workflow that really deploys                                                                                  |

The Fly apps keep the names in the repository because `deploy.yml` and the runbook's blocks use
them; no production exists that they could collide with. **While the GitHub secrets are set, every
push to `main` deploys to staging**, so nothing is merged during the rehearsal, and the secrets are
removed at the end.

## Expected cost

Prices as published on 2026-12-22.

| Provider          | For one day                                                                                                                                         | Expected                           |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Neon              | 0.25 CU for 24 h is 6 CU-hours per project; the Free plan includes 100 per project and needs no card                                                | $0                                 |
| Upstash           | the Free plan includes 500,000 commands a month and blocks above it; without a card it cannot charge                                                | $0                                 |
| Vercel            | Hobby has no paid overage: it stops at its limits                                                                                                   | $0                                 |
| GitHub Codespaces | the Free account's monthly quota is 120 hours of compute, counted per core on larger machines; without a payment method it blocks and never charges | $0                                 |
| Fly.io            | both machines and the volume are about $6 a month at the listed US prices, somewhat more in Frankfurt, so about $0.25 a day                         | $0 within the monthly $5 allowance |

**Upstash limits how long the worker may run.** Measured locally on 2026-12-22, an idle worker sends
about 3 Lua script calls a second to Redis, and those scripts run about 17 more commands. Upstash's
pages do not say whether the commands inside a script count. If they do, the free month is used up
in about 7 hours of worker time; if not, in about 2 days. So the worker runs at most 6 hours in all:
it is stopped whenever a step does not need it, and the usage page is read after the baseline.

**Fly.io is the only one that can charge.** Without a card its machines stop after five minutes, so
the rehearsal needs a card on the Fly account. Usage up to $5 a month is free, but above it the
organization moves to the paid plan by itself and the whole month is billed. Left running, the two
machines would pass $5 in about three weeks. Hence the limits: the Fly apps are destroyed on the
same day, at the latest three days after they were created, and the rehearsal stops if the usage
page shows more than $2. No plan is upgraded and no other card is added.

Sources: [Neon](https://neon.com/pricing), [Upstash](https://upstash.com/pricing/redis),
[Vercel](https://vercel.com/pricing), [Fly pricing](https://docs.fly.io/about/pricing),
[Fly Free plan](https://docs.fly.io/about/free-plan),
[Codespaces](https://docs.github.com/en/billing/concepts/product-billing/github-codespaces).

## Who does what

The maintainer creates the accounts, enters every password, token and card, and types every secret
the blocks read. Claude prepares each command, follows the results and keeps the record. No secret
goes into the chat, the repository or the record.

## Steps

1. **Set up** with the [one-time setup runbook](deployment.md#one-time-setup-runbook), then seed. In
   the Codespace check that `uname -r` does not name Microsoft and that `psql`, `pg_dump` and
   `pg_restore` are version 17, and sign `gh` in as a maintainer: the Codespace's own token cannot
   disable a workflow or set a secret. Use a dump directory under the home directory.
2. **Baseline.** Register two accounts and confirm both with their links, so that a purchase works
   whether or not the deployed commit already requires a confirmed account (ticket 89). Sign in, buy
   a ticket, change one password, reset the other with its link, and sign out everywhere.
3. **First pass: abandon it.** Take the apps off up to and including the old-password check, then
   follow "If you stop". Both apps must work again on the old cluster with the new password.
4. **Second pass: complete it.**
   1. Freeze deploys (step 1 of "Take the apps off"). Then make what the runbooks must change, after
      every password change of this pass, since a change or a reset invalidates the user's links:
      - keep one account signed in, and note the id of its session;
      - with the worker still running, request a reset for the first account, read its link and do
        **not** open it. Note its token's id, which is the id of its
        `user.password_reset_request_received` event. The link expires 30 minutes after the request,
        so have every later command ready before asking for it.
   2. Stop the worker (step 2). While the web app still runs, request a reset for the second account
      and note the id of its event. It is made only now because a running worker would decide it.
      Then take the web app off and prove that every writer has stopped.
   3. Right before the dump, check that the second account's id has no row in
      `identity.password_reset_request_decisions` and none in `identity.password_reset_tokens`, and
      record the row count of every table. Take the dump.
   4. Right after `pg_restore`, before any runbook, count every table of the new cluster: each count
      must equal the recorded one.
   5. Run the logical-restore runbook (`STEP='3'`) and its check. The second account's id must now
      have an `expired` decision and no token. The runbook adds exactly one decision per request that
      had neither, and no table changes its row count otherwise.
   6. Right before `STEP='4'`, check on the new cluster that both noted rows are still usable:

      ```sql
      SELECT (SELECT count(*) FROM "identity"."password_reset_tokens" WHERE "id" = '<token id>' AND "usedAt" IS NULL AND "invalidatedAt" IS NULL AND "expiresAt" > now()) AS usable_link, (SELECT count(*) FROM "identity"."user_sessions" WHERE "id" = '<session id>' AND "revokedAt" IS NULL AND "expiresAt" > now()) AS live_session;
      ```

      Both must be 1. If the link has expired by then, its invalidation was not tested and is not
      recorded as passed: nothing has started on the new cluster yet, so follow "If you stop", empty
      the new database and repeat this pass.
   7. Run `STEP='4'` and its checks. The noted token's `invalidatedAt` and the noted session's
      `revokedAt` must now be set, both `NULL` a moment before. These two values are the proof: once
      the apps are back, the link may be refused only because its 30 minutes are over.
   8. Bring back the worker, the web app and Deploy.
5. **Check.** The noted link and the kept session are refused, and the second account's request sent
   no link; sign-in, a password change, a new reset with its link, sign out everywhere and a purchase
   by a confirmed account work; the old cluster receives no connection. Row counts are not compared
   here: the running apps write rows of their own.
6. **Tear down** on the same day: remove the GitHub secrets, then delete the Vercel project, both Fly
   apps with the volume, the Upstash database, both Neon projects, the dump and the Codespace. Check
   each provider's usage page.
7. **Record** the result per row of the first table in this page, and correct the runbook, ADR 0033
   and the "Not verified" notes in one pull request.

**Stop conditions:** any block refuses for a reason the runbook does not explain; a provider asks for
a paid plan; Fly usage passes $2; or a step would need a check to be skipped or weakened.
