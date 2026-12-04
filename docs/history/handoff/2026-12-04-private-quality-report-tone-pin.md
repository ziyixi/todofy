# Pin the private console's quality report colour

Branch: claude/project-thread-6dpc9w
Status: merged
Archived: 2026-12-04

## Done

- The `private` gitlink moves from the revision #240 pinned to private `main`'s head, the merge commit of a
  web-console change: the private application's daily data-quality report is coloured by where it stands with the
  weekly gate instead of by its verdict. A report that holds nothing for the owner no longer reads red every day; a
  held cycle, a failed scheduled run or an accepted limit the gate names stays red, and without a gate that read the
  report it reads as before. Nothing else changes in this tree.

## Merge order

After #240, which pinned the previous private revision. The next private pin waits for this one. Its merge releases the
private application and then redeploys Home; it merges after the early-morning collection runs and the daily report,
when no collection job runs, because every private release recreates the collector.

## Evidence

- The private change: web `tsc` clean and 630 web tests passed; four adversarial review rounds before its merge, the
  last finding only a layout nit that was fixed. Its details stay in the private repository's archived handoff file.
- Branch CI on this pull request runs the selected private tests and `CI gate`.

## After release

- The `main` run's private release and Dashboard deploy pass, and the same-SHA `Personal cloud reconcile` is green.
- The console's quality card shows the new colour for the latest report.
- Rollback: a pin pull request back to the previous private revision, on a weekday.
