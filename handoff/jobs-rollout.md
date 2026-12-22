# Every scheduled job on the framework

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: jobs, platform, website-relay
Check: owner: none; an agent looks at the jobs named below at their next times, then deletes what is left of the old code

Rules, declaration and order are in [docs/jobs.md](../docs/jobs.md). A service moves with all its jobs in one change, which
also deletes its old code. The daily mail goes last, outside 05:00–07:30 Pacific, by its own change.

## Checked live on 2026-12-22

- The KV store's two jobs.
- The backups of Links, Tasks, Personal MCP, Storage, the trace store, Home, Mailsort, Model Router, Watch and Todofy: each
  made one more backup right after its release. Mailsort, Watch and Model Router write a new layout, and the restore drill
  of each passed with its first backup in it.
- Mail Hero's snapshot of the day was counted and not taken again; the website relay's job found the day's check.
- Home's page 后台任务 shows the record each application gives in its status. Money's and Piano's first looks waited for the
  Alarm a former release had set, or for the object's first call: a start now brings the Alarm forward.

## Still to look at

1. Mail Hero at the next 04:17 UTC: a snapshot starts, `backup_age_seconds` starts again from 0 within the half hour, then
   `second_copy_at_ms` moves.
2. The website relay after 10:17 UTC: one `cron` run of the website's daily check, and Home's website card shows its time.
   More than one a day means a failed one was repeated.
3. Home's page 后台任务: the VPS jobs show a record after their first look with the new image. A row that stays at
   看不到记录 is a fault.

## Left of the former backup layouts

- Model Router's former copies (`daily/`, `manual/`) expire by two lifecycle rules in `infra/storage.tf`. From 2026-12-30 both
  prefixes are empty: then delete the two rules, and the section on the former layout in `model-router/docs/backup.md`.
- Mailsort's and Watch's former backups stay as long as before: the newest 30 count both layouts. Delete the sections on the
  former layout in their `docs/backup.md` with the last one, near the end of January 2027. Their steps were run on
  2026-12-22 with invented data, to the end.

## Remaining

Recall archives all the time and Fleet stores nothing of its own, so neither has a job to move. `Wait`, and `once_per` in the
Go package, come with the first job there that needs them. The daily mail declares its day already.
