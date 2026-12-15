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
- The private gitlink moves to the private repository's merge of this branch: its web pages' mutations now run the latest committed
  render (a wrapper and a test), and its root handoff is shorter. Details stay in that repository's archive.

## Remaining

- None. After merge, the first `main` push of a new week (or with a new lockfile) shows one "Cache saved with key"
  per group, and no "Unable to reserve cache".

## Merge order

The private pull request first (merge commit), then the gitlink moves to its merge commit and this one squash-merges.

## Evidence

- `python3 -m unittest test_bazel_ci test_account_drill_workflow` (.github/scripts) pass.
- The private web unit tests, lint and type check pass locally; the private branch CI runs in this PR's run.
