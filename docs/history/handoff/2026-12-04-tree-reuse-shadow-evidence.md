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

The switch criteria were most decisions `full`, 0 mismatched or invalid manifests, and no main run slowed by more than
about 30 s. The same report re-run later on 2026-12-04, whose window held these 7 decisions and the 4 since, gave:

- 11 decisions: 10 `full` (`SAME_TREE_SAME_BASE`) and 1 `none` (`NO_GREEN_TREE_RUN`); would-be savings p50 3.94 and
  p90 25.01 runner minutes per full-scope push.
- Worker archives: 15 match, 0 mismatch, 0 invalid, 0 unreadable, 0 expired (8 unpaired: built by one run only).
- Lookup cost, from the step timings of the main push runs: the Changes baseline step, which makes the lookup, took 8
  to 12 s (median 9 s) on those 11 runs against 6 to 11 s (median 7 s) on the 29 main pushes before the shadow, about
  2 s more. Prepare private verification did not look up in `sha` mode (6 to 9 s); in `tree` mode it makes the same
  lookup, bounded by its 25-second budget.

The owner asked to finish the decoupling as soon as possible, so the switch to tree reuse went ahead after these 7
decisions instead of the planned 20, with the rollback kept to one repository variable. The other two criteria held.

## After release

The switch continues as the `tree-reuse-switch` handoff: main acts on the decision, and
`CI_REUSE_MODE=sha` restores the exact-SHA rule.
