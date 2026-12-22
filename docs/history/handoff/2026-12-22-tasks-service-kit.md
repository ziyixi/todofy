# Tasks is built with the service kit, and waits only so long for what it calls

Branch: claude/project-thread-pqdzgf
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Tasks' build files are the service kit's macros; its handwritten targets are gone. `worker_deploy` and the kit's
  package links take what an app adds (`tools/service-kit/worker.bzl`, `tools/bazel/worker.bzl`).
- `tasks/worker/src/dependencies.ts` gives every call its limit: D1 15 seconds, the backup bucket 30, a push service 5,
  Todofy 10 an attempt (a read is asked twice, a write once). `tasks/app.toml` declares Todofy, Storage and Home.
- `tasks/faults/` runs the production bundle while D1, Todofy, a push service, the backup bucket, Storage or Home never
  answers. Without the limits four of the seven tests fail: a silent backup bucket or push service held the jobs
  object's alarm, and with it every reminder.
- A mail call Todofy does not answer is 503 UNAVAILABLE, no longer 500.
- `tools/worker-test` applies a migration's trigger as one statement, and the Tasks runtime tests use that helper.

## Checks after the merge

- Tasks runs the merged commit or a newer one, and Home shows no drift for it.
- The next daily backup and its second copy are recorded, and a reminder still arrives.
