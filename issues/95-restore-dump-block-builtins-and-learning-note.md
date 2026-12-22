# 95: Restore dump block calls its tools past shell functions, and the learning note explains the sentinel

**What to build:** the two LOW follow-ups of ticket 88's last commit. An operator whose shell defines
a function or an alias named `cd`, `pwd`, `printf`, `find` or `mktemp` gets the same checks from the
dump and restore block of `docs/operations/deployment.md` as anyone else: the block calls the shell
builtins through `builtin` and the programs through `command`, as it already does for `uname` and
`ls`. No existing check is removed or relaxed.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] With shell functions named `cd`, `pwd` and `printf` exported into the block's shell, `dump` and
      `restore` resolve `DUMP_DIR` and `DUMP_FILE` as they do without them and never call the functions
- [ ] With shell functions named `find` and `mktemp` exported into the block's shell, `dump` still
      refuses a directory that others can write to, and creates its private directory with the real
      `mktemp`
- [ ] A directory name that ends in a newline still stops `dump` and `restore`

**Documentation deliverable (reviewed, not test-verified):** the learning note
`docs/learning/88-password-reset-change-and-sign-out-everywhere.md` explains the sentinel: command
substitution strips every trailing newline, so the block appends an `x` after `pwd -P` and removes
only that and the newline `pwd` adds, which keeps a directory name ending in a newline from being
read as its sibling. The text around the block in `docs/operations/deployment.md` says which tools
are called through `builtin` and `command`.
