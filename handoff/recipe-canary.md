# Release a shared Worker recipe change through one canary

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-03

## Done

- `//tools/cloud-release:worker_recipe` (tag `recipe:worker`) holds the shared Worker release recipe. No Worker
  release depends on it; the 14 Worker releases name it with `recipe-user:worker`, and Newsletter console carries
  `recipe-canary:worker`.
- `plan.py` writes `recipes` and `release_all` into the plan. On a `main` push `releases.py` releases a changed
  recipe's canary, lists its other users that are not releasing as `recipe_check_matrix`, or releases all 14 Workers
  when a commit's trailer block carries `Release-All: true`.
- `worker-recipe-check` runs the recipe's `check_only` preflight for those users; the 13 other Worker deploys wait for
  it. The canary, the gate and the private release do not.
- Rebased onto the tree reuse shadow; `metrics.py` counts recipe checks as their own category.

## Remaining

1. Branch CI green, then merge. The merge run releases each of the 14 Workers once (every recipe user is releasing,
   so no recipe check runs).
2. Archive this file in the last commit before the merge.
