# Let the infrastructure reconcile accept a reconcile after the private lane

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-05

## Done

- `infra/scripts/reconcile_policy.py` `context_problem` accepted a `workflow_run` source only from `CI and deploy`.
  Since reconciliation follows the Private lane in new mode, the infrastructure comparison of a reconcile after a
  settled lane run failed `RECONCILE_SOURCE_UNVERIFIED` before comparing anything (first seen on the first new-mode
  lane run's reconcile, 47484794215: the lane run and `Require the private lane result` passed, the private revision
  check reported the pin settled, and only `Infrastructure comparison and routine repair` failed).
- The source check now accepts a successful run of `CI and deploy` or `Private lane`, with the same branch, commit and
  repository checks as before. The workflow still decides which completions it follows; a failed, cancelled or
  shadow-named run is still refused.
- `infra/tests/test_reconcile.py` covers the lane source and its refusals.

## Remaining

- None on this branch. The next new-mode lane run's reconcile shows the infrastructure comparison passing.

## Merge order

Any time; it deploys nothing (the `release:` and `recipe:` queries over the changed labels are empty).

## Evidence

- `python3 -m unittest tests.test_reconcile` in `infra/`: 13 tests OK.

## After release

The reconcile after each settled or deferred lane run compares infrastructure as the reconcile after CI does.
