# Reconcile after a private lane run Deploy started

Branch: claude/project-thread-ckix7m
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Problem

Personal cloud reconcile follows each Private lane run through `workflow_run`. GitHub sends that event for no run that a
job's own token dispatched, and Deploy dispatches the lane that way, so none of the 11 lane runs Deploy started since
2026-12-15 was followed by a reconcile, one failed run included; all 179 other lane runs were.

## Done

- `private-deploy.yml`: input `start_reconcile` (set by Deploy only) and a last job that dispatches the reconcile with the
  run's ID and commit, whatever the run concluded. It never fails the lane run.
- `personal-cloud-reconcile.yml`: inputs `lane_run` and `lane_sha`; it waits for that run to complete and then goes through
  the same decision as after any other lane run. It compares no Workers and uses the automatic operation, not the
  dispatch input's default.
- `docs/ci-cd.md`, "Reconciliation follows the lane".

## After the merge

The next lane run Deploy starts logs `PRIVATE_LANE_RECONCILE_STARTED`, and a reconcile run started by
`github-actions[bot]` with `PRIVATE_LANE_RECONCILE result=` follows it.

## Limit kept

Infra auto apply also starts by `workflow_run`, so it does not follow a reconcile started this way; the next failed
reconcile that GitHub started itself brings it.
