# Login, status, reminders and backups as plugins; four apps on the service framework

Branch: claude/project-thread-zsgia4
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Four plugins of the service framework ([service plugins](../../service-plugins.md)): `login` (`packages/edge-auth`),
  `status` (`packages/ops-kit`), `notifications` (`packages/notify-kit`) and `backup` (`packages/backup-kit`). An app says
  so in app.toml and in one line of its build file; each plugin brings ready fault tests (`tools/<plugin>/testing`).
- Links, Fleet, Recall and Storage are built from the framework's macros and use the plugins they need. Their own copies
  of the owner's login, the Ops entrypoint, the status writer and the build rules are deleted. No access policy changed.
- One backup job for every app (`packages/backup-kit/src/job.ts`), over a Durable Object's SQLite (`sqlBackup`, as before)
  or a D1 database (`d1Backup`, new). Links runs on it; its runner, its lock and its copy of the run ledger are deleted.
  The bucket, the layout, the manifest and the retention of its backups are what they were.
- Links keeps the job's state in the LinksBackup object now. The bucket's old `state.json` is read by nothing and stays.

## Evidence

- Old and new code backed up the same D1 (1,500 links, 6,000 revisions, 400 requests). Both backups were restored with
  `links/tools/backup-restore.ts` and wrangler into new databases: `verify PASS`, every row equal to the source, and the
  two manifests name the same rows.
- The kit's existing write, restore, drill and retention tests pass unchanged.

## After the release

- Links makes one fresh backup at once (its state starts empty), then one a day at 05:25 UTC; its second copy follows.
  Home shows Links ok, with `last_backup_at` of the release day.
- Without a login the pages of Links, Fleet, Recall and Storage still send the browser to Access.

## Next

- Tasks, Mailsort, Watch and Model Router still run a backup job of their own. Tasks needs `d1Backup` to read by rowid.
- The job's own clock (`job.ts`) is replaced by the jobs plugin once that is on main.
