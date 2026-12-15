# Every workflow listed, and Home watching the scheduled ones

Branch: claude/project-thread-hzxy75
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- `config/github-workflows.toml` lists every workflow of both repositories: file, schedule (exactly the file's cron
  lines), purpose, and who watches it (`home`, a workflow Home reads that runs after it, `dispatch`, `call`, or `none`
  with a reason, private only). `.github/scripts/github_workflows.py` checks it against the files (rule WORKFLOW,
  `test_github_workflows.py`; with the private checkout mounted at `private/` also the private files) and generates
  Home's copy `dashboard/worker/src/actions-workflows.json`. The two Python tests that parsed Home's old hand-kept
  tables (`test_wrangler_configs.py`) are gone; the lane and reconcile tests read the generated copy.
- Home reads 14 workflows (was 9): Deploy, Dependency audit, Branch cleanup, Tasks Mac and Private operations
  (scheduled runs only) joined. Each failing workflow is no longer re-read on every tick: at most five, those read
  least recently (`ACTIONS_REREADS_MAX`), so `ACTIONS_CALLS_PER_TICK` fell from 10 to 6.
- New `actions_schedule_missed` warning: a scheduled workflow whose last run GitHub started by itself (or, never seen,
  Home's first read) is older than its `overdue_hours` (at least 24 h; GitHub starts this repository's schedules hours
  late and drops some). Metrics `workflows_overdue` and `<name>_hours`.
- The agent's item read names `.github/workflows/<file>` as the fix scope of a workflow's item (the directory for the
  schedule and disabled warnings), instead of Home's own directory; the policy guards it, so the fix run explains or
  hands on and never edits it unattended.
- Labels and guidance for the new codes; design §4.1, CI/CD "Workflows at a glance", AGENTS.md WORKFLOW bullet.

## Why

New account drill on `main` failed for hours with nothing but an inbox item; several scheduled workflows were never
watched at all, and nothing noticed a schedule GitHub did not start.

## Merge order

The private policy rules for the new codes merge first (private repository, its own handoff); this branch pins that
commit, so the policy that names them reaches Home with the parser that raises them.

## After merge

- Home's next release: its digest raises the new codes only for real failures; `actions_schedule_missed` names only
  workflows GitHub really has not started (hourly Deploy and Secrets sync had no scheduled run yet on 2026-12-15).
- Follow-up [scheduled-workflows-acceptance](../../../handoff/scheduled-workflows-acceptance.md): the drill's next
  run on `main` passes.
