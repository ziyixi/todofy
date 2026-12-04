# Collect the tree reuse shadow evidence

Branch: none
Status: merged
Archived: 2026-12-04

## Done

Every `main` push's Changes job decided, read-only, which green branch run of the same code tree it could reuse, and
logged it as one `REUSE_SHADOW` line while `CI_REUSE_MODE` was unset and the exact-SHA rule still decided what was
reused. Before the shadow landed, a live replay compared the Worker archives of two same-tree runs: 14 of 14 matched.

## Evidence

`python3 tools/bazel/ci/metrics.py reuse --runs 20` on 2026-12-04:

- 7 `main` pushes carried a decision; all 7 were `full` with reason `SAME_TREE_SAME_BASE` (no `partial`, no `none`).
- Would-be savings per full-scope push: p50 3.97 and p90 29.49 runner minutes (public check groups other than `cpu`
  and `container`, Worker archive builds and private test shards; an upper bound).
- Worker archive digests, main build against the named branch build of one tree: 14 match, 0 mismatch.

The owner asked to finish the decoupling as soon as possible, so the switch to tree reuse went ahead after these 7
decisions instead of the planned 20, with the rollback kept to one repository variable.

## After release

The switch continues as the `tree-reuse-switch` handoff: main acts on the decision, and
`CI_REUSE_MODE=sha` restores the exact-SHA rule.
