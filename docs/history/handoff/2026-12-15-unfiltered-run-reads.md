# Home and the automatic infrastructure apply read unfiltered run lists

Branch: claude/project-thread-x7ewii
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: deploy-state, dashboard

## Goal

GitHub's Actions run listing filtered by `status` lagged the plain listing by 25 minutes or more on 2026-12-15. The
release path stopped trusting it in `docs/history/handoff/2026-12-15-private-ledger-branch.md`; two readers outside
that path still filtered by status.

## Done

- `dashboard/worker/src/github-actions.ts` `runsUrl`: Home's per-workflow read drops `status=completed`; `listedRuns`
  already keeps only completed runs by their own `status`, so a run that just recovered a failing workflow is seen on
  the next read instead of after the filtered index catches up. Page size stays 10.
- `.github/scripts/infra_auto.py` `reviewed_apply`: reads the plain listing (fresh) and the `status=success` listing
  (reaches further back) of Infra apply and takes the newest run by id that is a completed, successful
  `workflow_dispatch`; a dispatch that just succeeded can no longer be missed, which would have let the automatic apply
  run a commit behind it.
- Tests: `dashboard/worker/test/github-actions.test.ts` (URLs), `.github/scripts/test_infra_auto_apply.py` (both
  listings, the newer by id wins, a failed, unfinished or non-dispatch run is no reviewed apply).

## Left

Nothing. The lane's and Deploy's in-flight checks (`status=queued|in_progress|…`) still filter; their concurrency
groups serialize the runs anyway.
