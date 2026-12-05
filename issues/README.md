# Issues (local tracker)

One file per ticket, written by `/devflow:to-tickets` and run by `/devflow:run`.

## File contract

devflow parses these files, so the format is strict:

- **Name:** `NN-kebab-slug.md`. `NN` is a global, zero-padded, two-digit number in dependency
  order (blockers first). Continue from the highest existing number in `issues/` **and**
  `issues/done/`: a number names exactly one ticket, forever.
- **Title line:** `# NN: Ticket title`. It becomes the commit subject.
- **Blockers:** exactly one line `**Blocked by:** None (can start immediately)` or
  `**Blocked by:** 03, 04` (two-digit numbers; titles may follow in parentheses).
- **Status:** exactly one line `**Status:** <value>`.
- **Ownership (optional):** one `**Owns:**` and one `**Shared:**` line listing the paths the ticket
  writes, comma-separated, or `None`. Only tickets whose lines do not overlap may run at the same
  time; a ticket without them runs alone.

| Status            | Meaning                                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------------- |
| `ready-for-agent` | Approved; a run may start it once its blockers are `done`                                          |
| `in-progress`     | Being implemented by a run                                                                         |
| `done`            | Finished in a run and archived in `issues/done/`                                                   |
| `blocked`         | A run could not finish it; needs a human                                                           |
| `ready-for-human` | Approved, but a human implements it; a run never selects it                                        |
| `deferred`        | Outside the current scope: never selected, and tickets blocked by it wait                          |
| `obsolete`        | Closed without being built; archived in `issues/done/` with a `**Closed:**` line giving the reason |

## Lifecycle

`issues/` is the active queue: a run picks tickets only from here. When a ticket passes its gate
and both reviews, the run marks it `done`, adds
`**Completed:** <date> on devflow/run-<id> (run <id>)` and moves it to `issues/done/`, in the
ticket's own commit on the run branch. Archived tickets are never picked again. They still satisfy
`**Blocked by:**` references and remain the audit record, so never delete them. Blocked tickets
stay here.

Size a ticket for one agent session: a ticket that does not fit is split, not stretched.

## Template

```markdown
# NN: <Ticket title>

**What to build:** the end-to-end behaviour this ticket makes work, from the user's perspective.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Acceptance criterion 1
- [ ] Acceptance criterion 2
```

Every acceptance criterion (`- [ ]`) must be verifiable by a named test: the reviewers treat a
criterion without one as not met, which blocks the ticket. A documentation requirement is
not a criterion. Write it as a `**Documentation deliverable (reviewed, not test-verified):**`
paragraph and put the behaviour it describes in a criterion that a test asserts.
