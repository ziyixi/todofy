# Every scheduled job on the framework

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: jobs, platform, website-relay
Check: owner: none; an agent checks each release below live, then deletes the one-time code

Rules, declaration and order are in [docs/jobs.md](../docs/jobs.md). A service moves with all its jobs in one change, which
also deletes its old code. The KV store's two jobs are live and checked. The daily mail goes last, outside 05:00–07:30 Pacific.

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

## After the release of Mail Hero's schedule

Only the clock and the record of its daily snapshot moved; the snapshot, its files and its restore are the former ones. The
first look finds the day's snapshot complete and counts it, so none is taken again and parsing does not pause. At the next
04:17 UTC a snapshot starts as before: `backup_age_seconds` starts again from 0 within the half hour, then
`second_copy_at_ms` moves. A snapshot that fails is tried once more an hour later, which it was not before.

## After the release of the website relay's job

The relay asks GitHub every hour at :17 whether the day's check has run since 10:17 UTC, and starts one only when it has
not. The first look after the release finds the day's check and starts nothing; the next day starts one run at 10:17 UTC,
and Home's website card shows that check's time. More than one `cron` run a day means a failed one was repeated.

## Remaining

1. Recall archives all the time and Fleet stores nothing of its own, so neither has a job to move.
2. Home's page 后台任务 after its release: every row has a record once its application, Fleet and then the platform are
   released (the VPS jobs after their first look with the new image: the KV store's two and the platform's backup; the
   daily mail at once, from its CronJob's runs). A row that stays at 看不到记录 is a fault of this change.
3. The rest of the order in docs/jobs.md, one service per change; `Wait`, and `once_per` in the Go package, with the
   first job there that needs them. The daily mail declares its day already.
