# Require per-Worker secret manifests and split the generated operations table

Branch: chore/retire-legacy-secret-fallback-and-zero-eslint
Status: in-progress
Updated: 2026-12-21

## Work

Read only the selected Worker's secret declarations. Keep registry exports, values and their generator intact while moving the operations data to its own module and pruning the last max-lines suppression.
