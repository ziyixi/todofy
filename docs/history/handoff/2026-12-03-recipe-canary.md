# Release a shared Worker recipe change through one canary

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-03

## Done

- `//tools/cloud-release:worker_recipe` (tag `recipe:worker`) holds the shared Worker release recipe. No Worker
  release depends on it; the 14 Worker releases name it with `recipe-user:worker`, and Newsletter console carries
  `recipe-canary:worker`.
- `plan.py` writes `recipes` and `release_all` into the plan. On a `main` push `releases.py` releases a changed
  recipe's canary and lists its other users that are not releasing as `recipe_check_matrix`, or releases all 14
  Workers when a commit's trailer block carries `Release-All: true`.
- `worker-recipe-check` runs the recipe's `check_only` preflight for those users. The 13 other Worker deploys wait for
  it; a held Fleet deploy also holds the VPS and Codex gateway rollouts, and a held Model Router deploy the VPS
  rollout. The canary, the gate and the private release do not need it to pass.
- `metrics.py` counts recipe checks as their own category and mirrors the canary and Release-All in its plan fallback.
- docs/ci-cd.md says when a recipe change needs `Release-All: true` and where the trailer goes.

## Evidence

Branch CI selected the 14 Worker releases with `recipe_check=false` and no image, extension or site release; the 14
Worker archives built. Unit suites pass; a new structural test keeps any job that does not wait for the check from
reading a held deploy's skip as "not selected".

## After release

First-run acceptance and the open questions continue as the `recipe-canary-acceptance` follow-up.
