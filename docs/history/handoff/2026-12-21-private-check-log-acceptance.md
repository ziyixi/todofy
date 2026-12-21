# Accept the quiet private check logs on natural runs

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: ci, private-lane
Check: owner: confirm private check logs stay sealed and quiet on natural runs

## Done

Private Bazel's build, test and rollback drill steps print their output only when they fail, retry a failing private
test up to twice and list tests by label hash (`docs/history/handoff/2026-12-04-private-check-retries.md`). Two
drills on that pull request's branch, with all three private shards selected, printed 0 label lines on every passing
private job.

## Remaining

1. The next pin pull request's branch CI is the first natural run. For each private plan and shard job,
   `gh api repos/ziyixi/todofy/actions/jobs/<id>/logs | grep -cE '@@?[^ /]*private//[A-Za-z0-9_]'` prints 0 on a
   passing job, and each shard's `PRIVATE_TEST_COUNTS targets=` equals its `PRIVATE_SHARD <i>/<n> targets=`.
2. On each private run until this file is archived, count `PRIVATE_TEST_FLAKY` lines and `retried=` totals in
   private job logs (counts only) and check 0 label lines on passing private jobs.
3. If a private step fails meanwhile, confirm the log shows only fixed codes, counts and label hashes, and that the
   run's `private-failure-logs-<job>-<index>-<attempt>` artifact holds its full output, the failing tests' logs
   included (`handoff/ci-supply-acceptance.md`).
4. On the next sharded run (a pin whose diff selects more than 30 private tests), the shards' `PRIVATE_SHARD`
   counts add up to the plan's `count=` and each matches its `PRIVATE_TEST_COUNTS`, each `PRIVATE_SHARD` line ends in
   `list_sha256=` and 12 hex digits (Python computes it since 2026-12-14), and the run's only private
   artifact is `private-target-index-<sha>` (`gh api repos/ziyixi/todofy/actions/runs/<id>/artifacts`), besides a
   failing job's sealed `private-failure-logs-*`.

## After release

Archive this file with the counts once items 1 and 4 are observed. If the retries hide a real failure
pattern or a passing job prints a label, fix it forward in a small pull request or revert the change.

## Disposition

The outstanding checks moved to `handoff/ci-reconcile-live-checks.md`. Consolidation does not establish live acceptance.
