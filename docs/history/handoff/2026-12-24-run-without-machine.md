# A run GitHub gives no machine, failed jobs by name, and which Access setting is missing

Branch: claude/project-thread-1klobp
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## Done

- **A run without a machine.** GitHub cancels a job after 15 minutes without a runner and calls the run failed, although
  nothing ran. Home reports it as `actions_no_runner` with how long it waits, not as the workflow's failure
  (`dashboard/worker/src/run-jobs.ts`). Deploy's job `schedules` runs its failed jobs again: one hour after the first
  attempt, then two hours after each later one, for three days (`.github/scripts/redispatch.py`). Both sides read the same
  cases (`dashboard/worker/test/fixtures/run-jobs-cases.json`).
- **A failed run by name.** Its item names up to three failed jobs and the step each stopped at (`failed_job`,
  `failed_step`), from one more read of GitHub.
- **`access_not_configured` by setting.** `packages/edge-auth` says which settings let no owner in (`problems`, in place of
  `configured`); `worker-kit` and `ops-kit` carry them into the status of every app that reports the code, as metrics
  such as `access_audience`, and Home's page shows them with what to do. No value of a setting leaves the app.
- **The Mac app's update feed.** A first publish that comes after a newer build leaves the feed alone
  (`.github/workflows/tasks-mac.yml`); a late re-run could move it back before. A read of the feed that fails ends the
  step instead of counting as no feed.
- A test of an app's daily backup (`tools/backup/testing/index.ts`) failed when it started near that app's backup time.
- The ops policy in the private repository knows the new code; it is pinned here.

## Evidence

- Tasks for Mac 1.0.3460 came out on the third attempt of its run (2026-12-24 01:28 UTC), after two attempts without a
  machine. On 2026-12-22 and 23 about half of the macOS attempts got one.
- `redispatch.py`, run read-only against GitHub, called the first attempt of that run one without a machine.

## After the release

- The job `schedules` in Deploy prints `RERUN_STARTED` for each run it starts again; most days it prints nothing.
