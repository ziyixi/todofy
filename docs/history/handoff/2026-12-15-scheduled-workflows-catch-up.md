# Scheduled workflows: faster reads, skipped schedules dispatched, drill step codes

Branch: claude/project-thread-hzxy75
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- Home fills each tick's Actions budget (`ACTIONS_READS_PER_TICK`, six reads, unchanged `ACTIONS_CALLS_PER_TICK`):
  the next workflow in turn, then the failing ones it re-reads, then the next ones in turn. All 14 listed workflows are
  read within three ticks (about 1.5 hours instead of 7), so a new failure becomes an inbox item that much sooner.
- `redispatch_hours` in `config/github-workflows.toml` (checked by `github_workflows.py`: only with `overdue_hours`,
  no `events`, not Deploy itself, 6 to `overdue_hours - 6`, the file dispatchable without required inputs). Deploy's
  new job `schedules` runs `.github/scripts/redispatch.py` on every run on `main` (after each CI run there, and
  hourly): a listed workflow whose newest run that a schedule started, or a job token dispatched, is older than its
  hours is dispatched on `main` (`REDISPATCH_STARTED`). Home counts that run like a scheduled one. Seven workflows
  carry it: Secrets sync 6 h, Deploy state 12 h, Code backup and Dependency audit 40 h, the two drills and Branch
  cleanup 192 h. The reconcile (its scheduled run also repairs) and Private operations (a required input, counted
  by schedule only) do not.
- The Clean VPS drill names the step an unexpected error broke (`DRILL_<STEP>_FAILED`, with the error's type and
  innermost frames that main added meanwhile) instead of the catch-all `DRILL_INPUT_OR_HOST_INVALID`; its steps include
  main's new host-agent and release-daemon phases.

## Why

GitHub starts this repository's scheduled runs hours late and skips some; Home only warned after `overdue_hours`, and
nothing started the skipped run. Home read one workflow per tick (seven hours per turn), and the drill's catch-all
code hid which step failed.

## After merge

- The next Deploy runs on `main` print one `REDISPATCH_FRESH` or `REDISPATCH_STARTED` line per listed workflow, and a
  started workflow's run shows `github-actions[bot]` as its triggering actor.
