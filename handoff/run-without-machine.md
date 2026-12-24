# A run GitHub gives no machine, failed jobs by name, and which Access setting is missing

Branch: claude/project-thread-1klobp
Status: in progress
Updated: 2026-12-24

## Done

- `.github/workflows/tasks-mac.yml`: a publish that comes after a newer build leaves the update feed alone; tested.
- `.github/scripts/redispatch.py`: Deploy's job `schedules` re-runs the failed jobs of a Home-watched workflow's newest run
  on `main` that got no machine (after 1, 2, 3 … hours, three days at most); `test_rerun_unassigned.py`; docs updated.
- `dashboard/worker`: `run-jobs.ts` reads a failed run's jobs once; the item names the failed job and step
  (`failed_job`, `failed_step`), and a run without a machine is `actions_no_runner`. Unit and runtime tests pass.

## To do

- Home docs (`dashboard/docs/design.md` §4.1, `limits.md` §3) and web texts (`lib/labels.ts`, `lib/alert-guidance.ts`,
  `labels.test.ts`) for `actions_no_runner`, `<name>_waiting_hours`, `jobs_failed`, `failed_job`, `failed_step`.
- `access_not_configured` names the missing setting: `packages/edge-auth` (problem names in place of `configured`), then
  `packages/worker-kit`, `packages/ops-kit`, the eight apps' status, contracts/ops-v1 texts and Home's labels.
- The ops policy in the private repository needs the new code before the public merge; pin it here.
- Lint, archive this file, open the pull request.
