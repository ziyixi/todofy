# Generate Home's private catalogue with the generator of the source Home is built from

Branch: claude/project-thread-7qqr5y
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- `.github/actions/private-catalog/action.yml`: new required input `generator-root`, the parent checkout whose
  `.github/scripts/private_catalog.py` (and the service-catalog modules it imports) writes the catalogue. Before, the
  generate step always ran the copy beside the action, which is the triggering commit's.
- `worker-release.yml` passes `generator-root: .release-source`, the checkout Home's archive and its catalogue parser
  were built from. A private lane run that deploys Home from a source older than its trigger failed on 2026-12-15 with
  `PRIVATE_CATALOG_INVALID`: the trigger's generator added `fix_roots` and `fix_splits`, which the older Home refuses.
- Reconciliation (`generator-root: .`, its checkout is its source) and the lane's Home comparison
  (`generator-root: .`, one generator for both private commits, so the digests differ only by those commits) keep
  their behaviour, now named.
- Tests: `test_worker_release_workflow.py` asserts statically that Home's catalogue generator is `.release-source`'s
  (the release step's inputs, the action's one generate step and Home's validator directory);
  `test_private_catalog.py` runs the generate step against a stub older parent and checks that its generator ran with
  the same command line; the reconcile, lane and composite-action tests name the new input.
- Docs: `docs/ci-cd.md` (private catalogue paragraph) and `dashboard/docs/setup.md`.

## Evidence

- Local: `test_worker_release_workflow`, `test_private_catalog`, `test_reconcile_workflow`,
  `test_private_lane_workflow`, `test_composite_actions` 122 passed; with the old action both new tests fail. The
  other workflow test modules show the same 3 failures as clean `main` in this container (private checkout and
  history fixtures). actionlint clean on the three workflows.

## After release

- The `main` run that lands this releases Home for its own change (the action is a Home release input), so its
  `Generate Home registration from the selected private source` step runs `.release-source`'s generator; Home's
  release must be green.
