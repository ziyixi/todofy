# Accept reconcile comparisons that pass over a newer main under the lock

Branch: none
Status: follow-up
Updated: 2026-12-14
Area: reconcile, infra
Check: owner: when a reconcile summary next says a newer main arrived during a lock wait, confirm that run succeeded

## Done

`docs/history/handoff/2026-12-14-reconcile-superseded.md`: a Personal cloud reconcile comparison job (infrastructure,
the VPS or a Worker) that finds a newer `main` once it holds its lock records `superseded=true`, compares nothing and
concludes `success`; `Require resolved infrastructure drift` still fails on `needs_manual` and `repairable`, and an
owner's `resume` or `record` still fails with `RECONCILE_MAIN_CHANGED`. Tested locally only.

## Remaining

The path needs `main` to move while a comparison waits behind a release or another reconcile, which happens on its
own on a busy day. On the first such run, check that it concluded `success`, that its summary says `A newer main
revision arrived while this job waited for the ... lock` (a Worker comparison prints `reconcile_superseded`), and that
the newer `main` got its own comparison. A reconcile that still fails at a lock recheck, or a `needs_manual` that
passes, is a regression. Then archive this file.
