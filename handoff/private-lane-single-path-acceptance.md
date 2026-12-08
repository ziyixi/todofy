# Accept the private lane as the only private release path

Branch: none
Status: follow-up
Updated: 2026-12-08

## Done

CI no longer releases the private application; the Private lane is the only path
(`docs/history/handoff/2026-12-08-private-lane-single-path.md`).

## Remaining

1. The merge's `main` push: CI lists no `Private deploy`, `Build Home artifact for private publication` or
   `Private release in the private lane` job, and `CI gate` is green.
2. The lane run at the merge commit settles (`PRIVATE_LANE_SETTLED`).
3. That lane run's Personal cloud reconcile is green, `Require the private lane result` and the private revision
   check included, and the reconcile run the merge's CI push run triggers concludes `skipped`.
4. The owner deletes the repository variable `PRIVATE_LANE`, which nothing reads.

Archive this file once 1 to 4 are observed. Rollback: revert the squash commit.
