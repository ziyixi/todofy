# Per-branch handoff files

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-03

## Done

The root [HANDOFF](../../../HANDOFF.md) is static. Each in-progress branch keeps one `handoff/<slug>.md`, released
work that waits for the owner or a natural run is a `Branch: none` follow-up, and finished files move here.
`//handoff:check` (`tools/handoff/handoff_check.py`) checks the root, the active files and these archives, including
the privacy rules of [AGENTS](../../../AGENTS.md). On branch pushes the Changes job runs `tools/handoff/merged.py`,
which refuses a changed file that names another branch and any file that names a branch already merged into or
deleted from `origin`. Every earlier root entry moved into a follow-up file or the
[latest-release archive](2026-12-03-latest-release.md). No release target is selected.

## After release

The first branch push after this lands runs 'Check that handoff files describe unmerged branches' in Changes and
should report no errors; main pushes and dispatches show it skipped. The root size and static rules stay advisory
until the `handoff-root-rules` follow-up closes.
