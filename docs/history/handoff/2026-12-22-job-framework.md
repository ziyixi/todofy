# One framework for scheduled and long jobs, first on the KV store

Branch: claude/project-thread-qd3ply
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The owner asked for jobs whose resuming, single execution, timeout, freed locks, catch-up and records come from a
framework, so that the application writes only its steps, read the summary, and said to spread it. The design, the
comparison and the order of the move are in [docs/jobs.md](../../jobs.md). What is left is in
[jobs-rollout](../../../handoff/jobs-rollout.md).

- `packages/go-jobkit/durable`: slots, step record, timeout, exclusion, catch-up, run record, and an exit code that says
  whether the job is late. Its tests kill, stop and double real processes.
- `[[jobs]]` in app.toml: `tools/service-catalog/scheduled_jobs.py`, read by the catalog, which also requires the CronJob
  of the same name. `go_service_jobs` is the plugin: a Go interface with a method for each declared job.
- The KV store runs its daily backup and its hourly delta on it, `kv-store job <id>`. The tests kill the process at each
  request of a run, look again, and restore. The old whole-copy and delta functions, their lock file and both old
  commands are deleted.
