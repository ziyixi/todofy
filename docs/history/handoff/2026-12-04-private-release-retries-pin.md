# Pin the private release retries

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-04

## Done

- The `private` gitlink moves to the head of the private change that retries transient dependency reads and the
  registry login during the private release (server errors, timeouts and dropped connections; never a write, never
  a 429). Each retry prints one fixed-vocabulary event, which the parent already projects as
  `PRIVATE_DIAGNOSTIC=RELEASE,RETRY,<DEPENDENCY>_<OPERATION>_<REASON>` (#236). Nothing else changes in this tree.
- The owner asked to land it at once rather than on Monday. The private change merged with a merge commit whose
  first parent is the revision `main` pinned, a second private merge archived its handoff file, and the gitlink
  moved to that second merge commit, private `main`'s head.

## Merge order

After #238. This pin is the next public pull request on the branch; nothing else waits on it. Its merge releases the
private application and then redeploys Home.

## Evidence

- Branch run on the private change's head: Private Bazel planned `release=true` and ran the 19 selected private tests
  (all passed, none retried) with 0 label lines in the private job logs; the deny-list over the public handoff files
  printed only its summary with 0 findings; `CI gate` green.
- The last commit moves the gitlink to the archive merge, which adds only private handoff files to the tested tree.

## After release

- The `main` run's private release and Dashboard deploy pass, and the same-SHA `Personal cloud reconcile` is green.
- Retry counts after release are tracked in the private repository's own handoff files.
- Rollback: a pin pull request back to the previous private revision releases it again on a weekday; follow the
  private repository's release notes for the collector.
