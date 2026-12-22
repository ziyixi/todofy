# Every scheduled job on the framework

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: kv-store, jobs, platform
Check: owner: both KV store jobs end with state done, then each service moves with all its plugins

Rules, declaration and order are in [docs/jobs.md](../docs/jobs.md). A service moves with all its jobs in one change, which
also deletes its old code. The daily mail goes last, outside 05:00–07:30 Pacific.

## After the KV store's release

- Within an hour: `kv-store-flush` in Fleet is ready and its look's log line says `"state":"done"` or `"nothing_owed"`.
- Next slot 11:35 UTC: `kv-store-backup` is ready, Storage's `kv_backup_age_hours` starts again from 0, and the look's
  log line says `"state":"done"`. A first look earlier in the day owes nothing older than 12 hours.

## Remaining

1. A Worker's side of the plugin, with the first service that uses it. `worker_package` then has to link the npm packages
   a workspace package depends on.
2. Every scheduled job declared where it is, its code reading the time from the declaration, and a catalog check for
   clock triggers without one.
3. Home's page of all jobs (next run, last result, late, waiting for what) from `common.jobs.v1`, which nothing serves
   yet.
4. The rest of the order in docs/jobs.md, one service per change; `Wait`, and `once_per` in the Go package, with the
   first job there that needs them. The daily mail declares its day already.
