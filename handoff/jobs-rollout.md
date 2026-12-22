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

## After the release of the ten Workers' backups

Links, Tasks, Money, Personal MCP, Storage, the trace store, Home, Mailsort, Model Router and Watch: each makes one more backup
right after the release (its record is new), then one a day at its time. `backup_age_seconds` starts again from 0 and no
`backup_failed` appears.

Mailsort's backups change their layout (`mailsort-backup-v2`), so its store forgets the former job's, restore's and drill's
records once (`forgetFormerBackups` in `mailsort/worker/src/state.ts`): a backup and a restore drill of the new layout follow
at once, and Home's `restore_drill_age_hours` starts again from 0. Delete that function in the next change to Mailsort. Watch's do too (`watch-backup-v2`), with
the same one-time function in `watch/worker/src/state.ts` and the same signs; the files under `evidence/` are not copied
again, and its second copy checks each of them once.

Model Router's backups change their layout too (`model-router-backup-v2`), with the same one-time function in
`model-router/worker/src/upkeep.ts` and the same signs. The copies in the former layout expire by two lifecycle rules in
`infra/storage.tf` (`daily/`, `manual/`). From a week after the release both prefixes are empty: then delete the two rules
and the function.

The change is finished only when each of the three wrote a complete backup in its new layout and its drill restored it: Home
shows `backup_age_seconds` and `restore_drill_age_hours` near 0 and no `restore_drill_failed`. The backups in the former
layout stay as long as before (the newest 30 count both layouts). Each app's `docs/backup.md` names the commit that restores
one and the steps, which were run on 2026-12-22 with backups the released code wrote; delete those sections with the last
such backup (Model Router a week after the release, the others 30 backups later).

## After the release of Todofy's backup

Its state starts anew (the core drops the tables `backup_state` and `second_copy_state`), so a backup follows at once and
mail waits for it for a few seconds: `backup_age_seconds` starts again from 0, then `second_copy_at_ms` moves. The format
is the former one: Storage's next drill and `tools/backup_restore.py` read both. Delete the two `DROP TABLE` lines in
`todofy/worker/src/runtime/coordinator.ts` in the next change to the core.

## Remaining

1. Mail Hero's daily backup is still the app's own (its deletion journal needs a decision first). Recall archives all the
   time and Fleet stores nothing of its own, so neither has a job to move.
2. Every scheduled job declared where it is, its code reading the time from the declaration, and a catalog check for
   clock triggers without one.
3. Home's page of all jobs (next run, last result, late, waiting for what) from `common.jobs.v1`, which nothing serves
   yet.
4. The rest of the order in docs/jobs.md, one service per change; `Wait`, and `once_per` in the Go package, with the
   first job there that needs them. The daily mail declares its day already.
