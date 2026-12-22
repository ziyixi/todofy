# Ten Workers' backups on declared jobs; Mailsort, Model Router and Watch on the shared backup host

Branch: claude/project-thread-qd3ply
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The daily backups of Links, Tasks, Money, Personal MCP, Storage, the trace store, Home, Mailsort, Model Router and
  Watch are `[[jobs]]` rows of their `app.toml` ([docs/jobs.md](../../jobs.md)). `@ziyixi/worker-jobs` decides when one
  starts, is tried again (an hour later), is made up and is given up (after 24 hours); the backup kit's own clock, its
  retry times and every app's copy of them are deleted.
- Mailsort, Model Router and Watch run their whole backup on `@ziyixi/backup-kit/host`. Their own jobs, retention, second
  copies, checks, restores, operation ledgers and restore tools are deleted, with the tests of those copies.
- The kit learned what they needed: files the rows name (`files`, copied once under `evidence/` for all backups, Watch),
  text beside a D1 database (Model Router's bodies), backups that may live only so long (`expires`), an app's other
  operations on the same run ledger (`hosts`), and a drill pace of the app's own.
- `tools/backup-restore/object-kit.mts` moves such files too, so Watch's tool is one call.

## What changed for the three apps

- The formats are `mailsort-backup-v2`, `model-router-backup-v2` and `watch-backup-v2`. Backups in the former formats stay
  in their buckets until the retention or a lifecycle rule removes them; the new code does not restore them.
- Each makes one backup and one restore drill right after its release. The former jobs' records are forgotten once.
- Model Router reads its request log and keeps bodies as before; its copies are under `backups/`, and `backup_now` is no
  longer refused in maintenance.
- `backup_failed` is a signal of Model Router now, and its `backup_stale` is critical, as in the other apps.

## After the merge

[handoff/jobs-rollout.md](../../../handoff/jobs-rollout.md) holds what to look at after the release, what to delete a week
later, and the jobs still to move.
