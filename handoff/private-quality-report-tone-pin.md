# Pin the private console's quality report colour

Branch: claude/project-thread-6dpc9w
Status: in-progress
Updated: 2026-12-04

## Remaining

- The `private` gitlink moves from the revision #240 pinned to private `main`'s head, which adds one web-console
  change: the private application's daily data-quality report is coloured by where it stands with the weekly gate
  instead of by its verdict, so a report that holds nothing for the owner no longer reads red every day. Nothing else
  changes in this tree.
- Merge after the early-morning collection runs and the daily report, when no collection job is running: every private
  release recreates the collector.
