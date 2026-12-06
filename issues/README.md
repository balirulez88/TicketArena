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
- **Ownership (optional):** one `**Owns:**` and one `**Shared:**` line, each a comma-separated list
  of paths or globs, or `None`. A ticket missing either line, or with no `Owns` paths, runs alone.
  - `Owns`: the paths the ticket's implementer may write in its own worktree while another ticket
    runs. A change outside them is refused when the ticket is integrated.
  - `Shared`: files several tickets touch (indexes such as `docs/index.md`). The parallel implementer
    leaves them alone; they are updated in the run's worktree after the ticket is integrated, one
    ticket at a time.
  - Two tickets may run at the same time when neither blocks the other, neither's `Owns` overlaps
    the other's `Owns` or `Shared`, and the reverse. Two `Shared` lists may overlap.
- **Pull request (optional):** one `**PR:** <group>` line after `**Shared:**` (lowercase letters,
  digits and hyphens, starting with a letter). With `parallel.groups` on in `.devflow/config.json`,
  each group gets its own branch and pull request and closes on its own. Tickets that block each
  other are always in one group, so give them the same name or none; without the line, connected
  tickets form one group and every other ticket its own.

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
