# Split dataset calculations into focused internal functions

Branch: codex/simplify-dataset-builders
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Extract the statement, window, store and array calculations in six large modules of research-datasets. Keep the existing function signatures, formulas and clocks. Lower the Python lint ledger only for these files.

## Evidence

The package, repository audit and handoff checks passed with `bazel test --nocache_test_results //packages/research-datasets:check //.github/scripts:audit_test //handoff:check`. The ledger fell from 53 to 18 findings. Compared with the base, all 270 pre-existing module functions and methods retain their signatures and decorators. Numeric literals and arithmetic expressions match. Across six synthetic test modules, 81 cases passed on each side and the values, columns, dtypes and indexes of 1,310 returned frames matched. The feature groups and default recipe are untouched. Verify main CI and reconciliation after merge.
