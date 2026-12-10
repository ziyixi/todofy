# The reconcile's Worker list follows the catalog

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- `catalog.py` writes the reconcile's Worker list (`.github/workflows/personal-cloud-reconcile.yml`: the `workers`
  matrix, region `reconcile-matrix`, and the `record_app` choices, region `reconcile-record-options`) from
  `ci_jobs.reconcile_region`: every release unit but the static website, in Worker position order. A new Worker app no
  longer edits the reconcile workflow. The set is the same; the order is now position order.
- `.github/scripts/test_reconcile_workflow.py` reads both lists from the parsed workflow. docs/service-catalog.md
  generated outputs and the regenerate diff list.
