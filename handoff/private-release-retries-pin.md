# Pin the private release retries

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-04

## Done

- The `private` gitlink moves to the head of the private change that retries transient dependency reads and the
  registry login during the private release (server errors, timeouts and dropped connections; never a write, never
  a 429). Each retry prints one fixed-vocabulary event, which the parent already projects as
  `PRIVATE_DIAGNOSTIC=RELEASE,RETRY,<DEPENDENCY>_<OPERATION>_<REASON>` (#236). Nothing else changes in this tree.

## Remaining

1. Branch CI on the private change's head: Private Bazel plans `release=true` (the change is a private release
   input), the selected private tests pass with 0 label lines in the private job logs, and `CI gate` is green.
   Branch runs never deploy.
2. On a weekday morning PT, Monday 2026-12-07 or Tuesday 2026-12-08 (never 2026-12-10 to 2026-12-13, never
   Saturday 17:00 to Sunday 06:00 PT): merge the private change with a merge commit whose first parent is the
   revision `main` pins, then in this branch's last commit move the gitlink to that merge commit and archive this
   file. Before the squash-merge, check that the pinned commit is private `main`'s head or behind it
   (`gh api repos/ziyixi/todofy-private/compare/<pin>...main` reports `identical` or `ahead`) and that the last
   branch run is green.

## Merge order

After #238. This pin is the next public pull request on the branch; nothing else waits on it. Its merge releases the
private application and then redeploys Home.

## Evidence

To record from the last branch run before the squash-merge: the plan's `release=true`, the private test counts, 0
label lines, and `CI gate`.

## After release

- The `main` run's private release and Dashboard deploy pass, and the same-SHA `Personal cloud reconcile` is green.
- Retry counts after release are tracked in the private repository's own handoff files.
- Rollback: a pin pull request back to the previous private revision releases it again on a weekday; follow the
  private repository's release notes for the collector.
