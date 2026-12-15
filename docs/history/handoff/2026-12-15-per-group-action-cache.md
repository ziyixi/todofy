# One action cache entry per check group, and a private pin

Branch: claude/project-thread-9jpxbr
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- `.github/workflows/ci.yml` and `account-drill.yml`: the check groups' action cache key ends with the group. Shards
  of a family (`workerd-1` to `-3`, `browser-1` and `-2`) used one key: the first shard's save won, the others logged
  "Unable to reserve cache", and every shard then restored that one entry for the rest of the week. A group without
  its own entry restores its family's newest entry of the same week, then of the same lockfiles, then any.
  `test_bazel_ci.py` covers the keys; `tools/bazel/ci/README.md` describes them (its old "trims to 1.5 GiB" and
  "keys carry the revision" sentences no longer matched the workflow).
- The private follow-up (its web pages' mutations now run the latest committed render, and a shorter root
  handoff) merged into the private repository and reached the parent through another pin that landed first; this
  branch keeps `main`'s gitlink. Details stay in that repository's archive.

## Remaining

- None. After merge, the first `main` push of a new week (or with a new lockfile) shows one "Cache saved with key"
  per group, and no "Unable to reserve cache".

## Merge order

The private pull request merged first; `main`'s gitlink already contains it, so this pull request moves no gitlink.

## Evidence

- `python3 -m unittest test_bazel_ci test_account_drill_workflow` (.github/scripts) pass.
- The private web unit tests, lint and type check passed locally, and this branch's earlier CI run checked them
  (private plan and three shards green; only the not-yet-on-main pin check failed).
