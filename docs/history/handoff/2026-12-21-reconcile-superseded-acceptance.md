# Accept reconcile comparisons that pass over a newer main under the lock

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: reconcile, infra
Check: owner: when a reconcile next passes over a newer main under a lock, confirm it succeeded and what compared it

## Done

`docs/history/handoff/2026-12-14-reconcile-superseded.md`: a Personal cloud reconcile comparison job (infrastructure,
the VPS or a Worker) that finds a newer `main` once it holds its lock records `superseded=true`, compares nothing and
concludes `success`; `Require resolved infrastructure drift` still fails on `needs_manual` and `repairable`, and an
owner's `resume` or `record` still fails with `RECONCILE_MAIN_CHANGED`. Tested locally only.

## Remaining

The path needs `main` to move while a comparison waits behind a release or another reconcile, which happens on its
own on a busy day. On the first such run, check that it concluded `success` and that it says so: an infrastructure or
VPS job in the run summary (`A newer main revision arrived while this job waited for the ... lock`), a Worker job only
in its `Select the checked source under the release lock` log (`reconcile_superseded`), with `Compare actual
configuration` and every release step skipped. Then check what compares it instead: for infrastructure and the VPS, the reconcile after the newer `main`'s
own CI or lane run; for a Worker, the next daily run, the reconcile after the lane's daily run or a manual `check`,
not the newer `main`'s reconcile, which compares no Worker. If Home showed `actions_reconcile_failed` before that run,
the success cleared it although the run compared nothing there. A reconcile that still fails at a lock recheck, or a
`needs_manual` that passes, is a regression. Then archive this file.

## Disposition

The outstanding checks moved to `handoff/ci-reconcile-live-checks.md`. Consolidation does not establish live acceptance.
