# A failed Deploy run is an ops item

Branch: claude/project-thread-lzewz1
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: dashboard, deploy-state

## Goal

CI releases nothing since the Deploy workflow became the release controller
(`docs/history/handoff/2026-12-15-deploy-releases-everything.md`). A release, or its live verification, that failed
used to fail CI and so raise `actions_ci_failed`; now it fails Deploy, which Home did not watch, so nothing raised an
item and no unattended fix run picked it up.

## Done

- Home's GitHub Actions read (`dashboard/worker/src/github-actions.ts`) watches `deploy.yml` with the code
  `actions_deploy_failed` (last in turn) and requires it enabled. `ACTIONS_CALLS_PER_TICK` is 11 (one more than the ten
  watched workflows); the tick stays within `MAX_OUTBOUND_PER_TICK` (registry test).
- `item-codes.json`, the web label (`main 上的发布（Deploy）失败`; CI's own now reads `main 上的 CI 失败`) and the
  guidance (the same as the other workflow failures).
- The private ops rules name the code in R-home-32 (`code_change`), merged in the private repository first and pinned
  here.

## Checks

- `//dashboard/worker/test/...` (78 tests), the web labels test, worker and web lint and typecheck.

## After merge

- Home's next deploy reads `deploy.yml` in its turn; a failed Deploy run on `main` raises `actions_deploy_failed`
  (warning, `run_id` and `workflow_id` metrics) until a later Deploy run succeeds.
