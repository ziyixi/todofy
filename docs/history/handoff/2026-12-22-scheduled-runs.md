# Fewer scheduled runs, each with a record

Branch: claude/project-thread-f4fize
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The Claude project's own scheduled runs go from forty a week to seventeen, and the project finds its own missed ones
(owner, 2026-12-22). [Scheduled runs](../../scheduled-runs.md) is the design.

## Done

- `tools/scheduled-runs/`: the table of runs and `runs.py` (`begin`, `check`, `end`), with tests.
- The runbooks: one weekly upkeep does branches, CI health, rules and documents in one run; ordinary dependency
  upgrades only in the month's first run, and Renovate's own window is the month's first Monday; "the last seven days"
  is now "since the last run", so a missed week is not lost; state files and suggestions have one place.
- `run_report` knows the run `weekly_upkeep`. Branch cleanup runs early on Monday (UTC) in both repositories.

## After merging

The shared folder's settings and first records, the scheduled tasks' new prompts, and turning off the three tasks that
the weekly upkeep replaces are project settings, not commits; they follow the merge. The first Monday is watched in
[the audits' follow-up](../../../handoff/scheduled-audits-acceptance.md).
