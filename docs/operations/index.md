# Operations

[← System map](../index.md)

How TicketArena runs outside a developer machine. Local and CI infrastructure (Docker Compose) is
described in [workflow](../workflow/index.md#ci); this area covers production
([ADR 0013](../adr/0013-deployment-topology.md)) and the local load tests that measure it.

- [Deployment and operations](deployment.md): the production topology, configuration and where
  each secret lives, the deploy workflow, the [one-time setup runbook](deployment.md#one-time-setup-runbook)
  and [operating the demo](deployment.md#operating-the-demo) (health, logs, rollback, rotation,
  scaling, recovery).
- [Logical restore rehearsal](logical-restore-rehearsal.md): the plan for trying the logical restore
  runbook on a staging deployment: what it proves, resources, expected cost and steps. Not run yet.
- [Load tests](load-tests.md): the k6 suite against the load-test Compose stack (`infra/load`), how
  each scenario is judged, and the recorded results per criterion (queue storm, hot seat,
  durability cost of NATS `sync_interval`).
- [Local stack](local-stack.md): the whole application on one machine with one command
  (`infra/local/compose.yaml`): what starts in which order, ports, configuration and resetting it.
