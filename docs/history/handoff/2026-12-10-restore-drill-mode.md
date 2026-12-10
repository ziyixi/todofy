# Mailsort and Watch restores get a drill mode

Branch: claude/project-thread-b2kqyz
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- Mailsort's and Watch's own restores (`worker/src/restore.ts`) gain the drill mode the shared restore has: `startDrill`
  restores the newest complete backup (`latest.json`) into a scratch object of the class, with every check of an
  owner's restore and the restored state's own safety on real rows; its end, passed or failed, empties the scratch and
  keeps only the state, which stays unfinished (`restoreUnfinished` / `restoreBlocking`), so the scratch never runs the
  app's work. A drill that ended starts over; a running one resumes; an owner's restore and a drill never go over each
  other. `drillView` gives the state in the shape `drillTick` reads.
- They keep their own restores: their backups' layout (Mailsort's schema statements in the manifest and WITHOUT ROWID
  tables, Watch's evidence copies) is not the kit's, and changing it means changing live backup bytes.
- Mailsort's drill skips the daily share of SQLite writes (the account is on Workers Paid; a drill that waited a day
  would only reach the 6-hour deadline). Watch's drill writes nothing into the evidence bucket: it reads and checks
  every copy, and a copy that is gone or differs fails it `evidence_mismatch`.
- `@ziyixi/backup-kit` `drill.ts`: `DrillScratch.drillState()` answers a `DrillState` (the fields `drillTick` reads), which
  the shared restore's state already is.

- Release fix on the same branch: `tools/deploy-probes/production.sh` reads the deployment and its version again after
  5, 10 and 15 s when either read fails, as it already did for a version not built from this source (#405). The
  Newsletter console job on 2187a895 deployed and then failed its check on `versions view` of the new version, 15 s
  after the deploy.
- CI fix: Storage's 50,000-row restore test (`worker/test/restore.test.ts`) gets 30 s in place of vitest's 5 s default;
  it failed main's CI on d5326484 at 5.09 s (and earlier runs the same way).

## Next

Carried by the next branch's own handoff:

- Wiring the drills into MailsortState and WatchState (the scratch's calls and Alarm, the main object's `drillTick`,
  Ops and `app.toml`) is the restore-drill work's, told when this merges.

## Merge order and checks

- Releases Mailsort and Watch (their Worker sources change; the kit change is a type only). Nothing calls the drill
  mode until the wiring lands, so the live apps behave as before.
