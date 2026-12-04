# Pin the private web console overhaul

Branch: claude/project-thread-vro593
Status: merged
Archived: 2026-12-04

## Done

- The `private` gitlink moves from the revision #253 pinned to private `main`'s head. That head is the merge commit of
  an overhaul of the private application's web console, answering fourteen owner complaints about its pages.
- The console now shows a six-step data flow, sorts data-quality findings so that only critical ones ask the owner,
  splits version details into tabs, draws its comparison chart itself and simplifies the weekly settings and the
  rebalance calculator.
- The private application's API gains two optional fields: a source version on one chart segment, and a separate
  post-publication series that readers built before it skip.
- Nothing else changes in this tree.

## Merge order

- This follows #253. The next private pin waits for this one.
- Its merge releases the private application and then redeploys Home.
- It merges on a weekday, outside the early-morning collection runs and before Saturday's 01:00 PT update. Every
  private release recreates the collector, so the merge waits until no collection job is running.

## Evidence

- The private change was checked before merge:
  - web `tsc` is clean, 811 web tests and 12 browser checks pass, and the related collector test files pass;
  - a four-lens adversarial review confirmed 20 issues, all fixed; two further checks confirmed 7 smaller ones, all
    fixed;
  - the private Bazel shards passed on the pre-merge pin of the same tree.
- Its details stay in the private repository's archived handoff file.
- Branch CI on this pull request runs the selected private tests, the guarded-path check and `CI gate`.

## After release

- Check the `main` run: the private release and Dashboard deploy pass, and the same-SHA `Personal cloud reconcile` is
  green.
- Open the console's overview, data flow, data quality, arena and weekly pages read-only and compare them with the
  post-deploy checks in the private archived handoff.
