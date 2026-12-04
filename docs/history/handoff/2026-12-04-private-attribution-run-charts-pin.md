# Pin the private attribution drill-down and run charts

Branch: claude/project-thread-vro593
Status: merged
Archived: 2026-12-04

## Done

- The `private` gitlink moves from the revision #263 pinned to private `main`'s head. That head is the merge commit of
  three owner complaints the console overhaul (#259) had left for later, built in parallel and merged together.
- The model-explanation pages now nest each input group into named sub-groups and single columns, and show each
  sub-network's measured contribution to the final score next to its blend weight. Both come from a new optional
  analysis notebook template, added beside the existing ones, whose bytes stay unchanged.
- Charts that a training notebook used to draw as images are now drawn by the console from data stored with each
  run. The private API gains one read-only call for that data; it only adds proto messages and fields.
- The private application's unused chart stage is removed. Nothing else changes in this tree.

## Merge order

- This follows #263. The next private pin waits for this one.
- Its merge releases the private application and then redeploys Home. The new read-only call must reach the backend
  with or before the edge Worker; one release deploys both.
- It merges on a weekday, outside the early-morning collection runs and before Saturday's 01:00 PT update. Every
  private release recreates the collector, so the merge waits until no collection job is running.

## Evidence

- The private change was checked before merge:
  - web `tsc` is clean, 844 web tests and the browser checks pass, and the related collector and model-library test
    files pass;
  - each of the three parts had a four-lens adversarial review; 27 confirmed issues were fixed, and a final check on
    the merged branch found two documentation issues, also fixed;
  - the private Bazel shards passed on the pre-merge pin of the same tree.
- Its details stay in the private repository's archived handoff file.
- Branch CI on this pull request runs the selected private tests, the guarded-path check and `CI gate`.

## After release

- Check the `main` run: the private release and Dashboard deploy pass, and the same-SHA `Personal cloud reconcile` is
  green.
- Open the console's chart and architecture pages read-only and compare them with the post-deploy checks in the
  private archived handoff.
