# Require per-Worker secret manifests and split the generated operations table

Branch: chore/retire-legacy-secret-fallback-and-zero-eslint
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Read only the selected Worker's secret declarations. Keep registry exports, values and their generator intact while moving the operations data to its own module and pruning the last max-lines suppression.

## Evidence

The latest successful source for each of 15 release units contained every required Worker manifest (16 of 16). No secret values were read. The 33 generated operation definitions match byte for byte. Pruning removed the final public ESLint suppression. All 141 local Bazel targets passed, including release controls, Home, catalog generation, new-app and docs checks. The shared preflight still reads the same per-Worker files for every current release. Verify the canary and read-only preflights on main.
