# Pin the private daily quality check's handling of delisted securities

Branch: claude/project-thread-6dpc9w
Status: merged
Archived: 2026-12-05

## Done

- The `private` gitlink moves from the revision #273 pinned to private `main`'s head. That head is the merge commit of
  a change to the private application's daily data-quality checks.
- Securities the source stops listing after they stop trading used to pile up until a guard for an incomplete source
  directory tripped, which held the weekly cycle. With this change such a security stops counting only when the
  source showed that it stopped trading. Any other absence still counts, so a truncated directory still trips the
  guard.
- A security-level repair run now reads the latest completed scheduled run's directory evidence as well as its own.
  Stale-series records of securities absent from a complete directory are closed as explained.
- Nothing else changes in this tree.

## Merge order

- This follows #273, which pinned the previous private revision. The next private pin waits for this one.
- Its merge releases the private application and then redeploys Home. Every private release recreates the collector,
  so the merge waits until no collection job is running.

## Evidence

- The private change was checked before merge:
  - the related collector suites pass (348 tests);
  - every new test fails when the behaviour it covers is removed;
  - three adversarial review rounds ran, and every confirmed issue is fixed.
- Its details stay in the private repository's archived handoff file.
- Branch CI on this pull request runs the selected private tests, the guarded-path check and `CI gate`.

## After release

- Check the `main` run: the private release and Dashboard deploy pass, and the same-SHA `Personal cloud reconcile` is
  green.
- After the next scheduled collection, the weekly gate names no quality blocker for the directory guard.
- Rollback: a pin pull request back to the previous private revision.
