# Pin the private guarded-path check and run it in Private Bazel

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-04

## Done
- Shared guarded-path cases: `dashboard/worker/test/fixtures/guarded-path-cases.json` (28 synthetic cases, the 21
  former inline ones plus 7), read by Home's guardrails test and by the private check's `--cases`.
- Private Bazel plan job: `Check the guarded public paths`, right after the submodule revision is verified, unverified
  runs only, env `GUARD_SINCE` (the private commit that adds the check) and `BASE_SHA`. A pinned revision that
  descends from `GUARD_SINCE` must contain the check (`GUARDED_PATHS_CHECK_MISSING` otherwise); an older one is
  skipped (`GUARDED_PATHS_CHECK_SKIPPED_OLD_PIN`).
- `test_bazel_ci.py`: the step's position, condition, env and arguments, and its behaviour on a synthetic private
  history. `docs/ci-cd.md` "Private checks": the check, its codes and the rename rule.
## Remaining
- The pin: the gitlink moves to the private branch head, then to the private merge commit after this branch's CI is
  green. If the private commit that adds the check is rewritten, `GUARD_SINCE` in the step moves with it.
## Merge order
1. The private PR (merge commit). 2. This PR moves the gitlink to that merge commit, CI green again, squash-merge.
## Evidence
## After release
- Main's Private Bazel plan job prints GUARDED_PATHS_OK; nothing deploys (release=false).
