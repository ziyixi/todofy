# Tasks, Links, Mailsort and Watch store their backup parts with the shared kit

Branch: claude/project-thread-b2kqyz
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- Tasks' and Links' D1 backups (`worker/src/backup-runner.ts`), Mailsort's (`worker/src/backup.ts`) and Watch's
  (`worker/src/backup.ts`) take the leaf steps of `@ziyixi/backup-kit` in place of their own copies: `storePart` (gzip,
  SHA-256 in the manifest and the object's metadata), `partKey`, `timestamp`, `nextDaily` (each app's daily start),
  `backupLog` and `backupOps` (Ops' `backup_age_seconds`, `backup_stale`, `backup_failed`). Mailsort keeps its
  `lastBackupAt` in milliseconds and Watch keeps its own time format there, as before. Keys, part bytes, manifests,
  states, schedules and log lines are what they were.
- Each app keeps its own job, state, cursors, encoding and retention: Tasks' D1 rowid pages with weekly retention and
  manual backups, Links' key cursors with `state.json` in the bucket, Mailsort's WITHOUT ROWID tables and its value
  encoding, Watch's evidence copies.
- The kit's top-level constants are plain literals (verify.ts too), so an app that uses one file of the kit carries
  nothing of the others; `backupOps` takes only the facts it reads.
- Tasks' Worker budget goes from 180 to 181 KiB gzip (`tasks/deploy/bundle-size.mjs`): the same code from the kit
  measures 59 bytes over 180 KiB, placed apart from what it compressed against. Tasks imports the kit last, which puts
  it beside the backup runner in the bundle (about 450 bytes less than first).
- Links, Mailsort and Watch link the kit (package.json, `kits`, the backup library's deps, their tests' links, the
  release artifacts' links). Docs: the kit README names the four apps; their backup docs name the kit.
- Release fix on the same branch: the record step (`tools/cloud-release/cloudflare.py`) reads a Worker's deployment
  and version, its routes and its D1 and R2 resources again after 5, 10 and 15 s on a Cloudflare 404, as it already did
  for a lagging version (#405). The Private lane on 954acca2 deployed Home and failed its receipt on such a 404, 2 s
  after the deploy.

## Next

Carried by the next branch's own handoff:

- C2 then continues with the remaining shared steps only where two apps do the same thing; after it, S2/S1/C8, then C7.

## Merge order and checks

- Releases Tasks, Links, Mailsort and Watch (their Worker sources change). After release: each app's next daily
  backup ends `ok` (Links 05:25, Tasks 10:00, Watch 11:23, Mailsort 11:41 UTC) and its manifest lists every table.
