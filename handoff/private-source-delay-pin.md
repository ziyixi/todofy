# Pin the private weekly gate's handling of two routine source delays

Branch: claude/project-thread-6dpc9w
Status: in-progress
Updated: 2026-12-04

## Done

- The `private` gitlink moves from the revision #249 pinned to private `main`'s head. That head is the merge commit of
  a change to the private application's daily data-quality checks.
- Two findings came from a source's timing rather than from bad data, and the weekly gate refused both. With this
  change neither holds the weekly cycle:
  - a weekly reference posting that arrives late or partial;
  - a security whose listing ended under a new ticker, while that rename awaits the weekly identity run.
- Any other failure still counts.
- The served quality report gains one field (`symbol_change_assets` on its job entries), and the console's run card
  shows it.
- Nothing else changes in this tree.

## Merge order

- This follows #249, which pinned the previous private revision. The next private pin waits for this one.
- Its merge releases the private application and then redeploys Home.
- It merges on a weekday, outside the early-morning collection runs and before Saturday's 01:00 PT update. Every
  private release recreates the collector, so the merge waits until no collection job is running.

## Evidence

- The private change was checked before merge:
  - the related collector suites pass;
  - web `tsc` is clean and 631 web tests pass;
  - two adversarial review rounds ran. The first confirmed four issues, all fixed; the second confirmed nothing.
- Its details stay in the private repository's archived handoff file.
- Branch CI on this pull request runs the selected private tests, the guarded-path check and `CI gate`.

## After release

- Check the `main` run: the private release and Dashboard deploy pass, and the same-SHA `Personal cloud reconcile` is
  green.
- On Saturday, after the morning report, the weekly gate names no quality blocker for the two findings.
- Rollback: a pin pull request back to the previous private revision, on a weekday.
