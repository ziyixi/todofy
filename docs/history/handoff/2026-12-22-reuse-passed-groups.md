# A push reuses the checks that already passed

Branch: claude/reuse-passed-groups-1797964795
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Problem

The account runs 20 jobs at a time. 2,475 runs of 16 hours on 2026-12-22 held 281 runner hours, most of what those 20
can give, so waiting for a runner was the longest part of a run. Superseded runs were not the cause: they end a median of
12 seconds after the newer push and cost 1.8 % of the hours. Three other things were:

- After a run that was red or that a newer push had cancelled, the next push repeated every group that had passed in it.
  41 pushes did, for up to 26 runner hours; many fixed one file and repeated 600 to 1,200 checks.
- `main` repeated leaves the branch had proved in an earlier run, since an incremental plan names only its own groups.
- A family of tests always took all its shards. With one shard per three minutes of recorded time the same runs would
  have started 903 sharded jobs in place of 1,069.

## Done

- A branch push drops the leaves that its nearest earlier run proved, however that run ended. A group counts only when its
  job passed, and Target Determinator must find the leaf's inputs unchanged.
- The plan names what it dropped in `proven`. The next push and `main`'s `partial` and `merged` reuse count it as checked.
  `main_always` leaves still run on `main`.
- The clean VPS drill keeps its question: `verified_ancestor` and `unproven_releases` look at a green run only.
- A family opens one shard per `SHARD_SECONDS` (180) of recorded time.

No check was removed. A failed lookup or comparison runs everything, as before.

## Check after the merge

`INCREMENTAL ancestor=… groups=<passed>/<all>` and `INCREMENTAL_REUSE … unchanged=<n>` in a branch run's Changes job.
