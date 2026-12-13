# Name the failed scheduled jobs on Fleet's job-failure signal

Branch: claude/ops-fix-fleet-job-names
Status: merged
Updated: 2026-12-13
Archived: 2026-12-13

## Done

- An unattended ops fix run (item M-50, Fleet `workload_job_failed`, count 1, opened 2026-12-13 13:00:52Z) could not
  tell which scheduled job had failed: the signal carried only its count, and Fleet's own status covers every job of
  the platform, the KV store, the private application and unlabelled ones.
- `fleet/worker/src/health.ts`: `workload_job_failed` now carries, beside `count`, one `job_<alias>` metric (value 1,
  hyphens as underscores) per failed job, the first 11 in alias order, within ops-v1's 12 metrics a signal; Home keeps
  signal metrics verbatim in the item's evidence, so the next ops round sees the job by its alias. The aliases are the
  observer's public workload aliases Fleet already holds; no exit code or log text (the observer reads only the
  CronJob's last schedule and success times, and ops-v1 carries no free text).
- Tests in `fleet/worker/test/report.test.ts`; `fleet/README.md` describes the metrics.

## After release

- When the Fleet release of this change is live and a job is still failing, the item's evidence names it.
