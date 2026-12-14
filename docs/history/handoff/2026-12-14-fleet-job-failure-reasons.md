# Say why a failed scheduled job ended on Fleet's job-failure signal

Branch: claude/project-thread-3qzqb2
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Fleet's `workload_job_failed` named a failed job (`job_<alias>`) but not why it failed: the observer read only the
  CronJob's last schedule and success times, so a job killed at its memory limit, past its deadline or evicted looked
  the same as one that exited with an error, and the next ops round had to guess.
- `proto/fleet/telemetry/v1/host_report.proto`: `WorkloadObservation` gains optional `last_failure` (`oom_killed`,
  `deadline_exceeded`, `evicted`, `error`) and `last_exit_code` (0-255); the published schema matches the IDL
  (`gen_schema.py --check`), new fixture `contracts/fleet-report-v1/fixtures/workload_job_failure.json`, documented in
  the contract README. Older observers leave both out.
- `platform/src/personal_cloud/observer/discovery.py`: one more fixed read, the labelled Pods with
  `status.phase=Failed` (the observer's role already lists Pods in every namespace; no RBAC change). A `degraded`
  CronJob row takes the newest failed Pod of its alias and namespace that started after the last success: the Pod's
  own reason (`Evicted`, `DeadlineExceeded`) first, else its container's (`OOMKilled`), else `error` for any other
  non-zero exit, and that exit code. No termination message or log text. A failed list read leaves only these fields
  out.
- `fleet/worker/src/health.ts`: the metric is `job_<alias>_<last_failure>` with the exit code as its value when the row
  says why (value 1 without a code), else `job_<alias>` as before; a name over ops-v1's 48 characters keeps the plain
  alias. Tests in `fleet/worker/test/failed-jobs.test.ts` (the job-name test moved there from `report.test.ts`, which
  was at its line limit), `platform/tests/observer/test_discovery.py`, `proto/test/python/test_fleet_telemetry.py`.
- Docs: `fleet/README.md`, `fleet/observer/README.md`.

## After release

- The Fleet Worker goes out with main CI; the observer with the next VPS release (the Platform image). When a
  labelled job next fails with its Pod kept, Home's item evidence shows `job_<alias>_<reason>` and the exit code.

## Evidence

- Local: `platform/tests/observer/test_discovery.py` 13 passed; Fleet worker vitest 116 passed; tsc, ESLint, Prettier
  and ruff clean; proto schemas match the IDL.
- The branch's `CI gate` passed (Bazel node, python, workerd, container and check shards; the platform image build;
  the clean host install and restore).
