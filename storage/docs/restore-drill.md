# Restore drills

A backup that was never restored is a guess. Once a month Storage restores the newest backup of every app whose second
copy it holds into an empty scratch database and checks it against the backup's manifest (`worker/src/drill.ts`), and
restores its own newest backup with its own restore code into an empty scratch StorageState
(`worker/src/restore.ts`). Ops reports the outcome per app, and Home shows a failed or overdue drill as a warning on
Storage's tile.

## What is drilled

- **Each second copy in Dropbox.** Every app in `BACKUP_OBJECT_CALLERS` but `private-backup` (the private application's
  copy is an encrypted repository, which it drills itself every month). A copy lives in the app's namespace
  (`<app>-copies`) under the same keys as in the app's own bucket; the drill takes the newest `backups/<job start>/`
  folder whose `manifest.json` is there (a copy writes its manifest last). A copy without such a folder is read as
  native snapshots ([below](#native-snapshots): Mail Hero's).
- **The VPS's backup.** Once its first backup committed, the newest in `vps-copies` as the app `vps`
  ([VPS backup](vps-backup.md)).
- **The KV store's backup.** Once its first backup committed, the newest base manifest in `kv-copies`
  (`manifests/<time>-base.json`) as the app `kv`: every content-addressed object it names is read through and its size
  and SHA-256 compared; nothing is loaded, and the drill reports no tables or rows.
- **Storage's own backup.** From its bucket `storage-backups`, the backup `latest.json` names, by Storage's own restore
  (below), once Storage made its first backup.
- **Storage's own second copy.** From `storage-copies` in Dropbox, through the same bounded scratch check as the
  other SQL copies. This namespace is internal and has no service binding.

The apps' backup formats share one shape, which is all a drill relies on: a manifest with a `format` of the form
`<name>-v<n>`, a `tables` list (at the top, or under the one key that holds it, as Tasks' `tasks` and the links app's
`links`), each table with its `columns` and `parts` of `{key, rows, bytes, sha256}`, and Personal MCP's `kv` family of
`[key, value]` rows. A part is gzip text, one JSON array per line, as wide as its table's columns; a value is null, a
number, a string, `{"blob": base64}`, `{"base64": base64}` (Watch) or `{"real": "Infinity"}`. A manifest may also name
files that many backups share, kept once under `evidence/` (`evidence: {root, objects: [{key, bytes, sha256}]}`: Watch's
page copies, Books' PDFs, Piano's scores, the trace store's day files); these are checked, not loaded
(`worker/src/drill-evidence.ts`).

## How a drill runs

StorageState's Alarm runs the drill as one of the jobs of `worker/src/schedule.ts`: one bounded step per invocation,
never during a restore.

1. **Plan.** The newest complete backup's manifest is read (at most 8 MiB) and planned: every table, every part, at most
   10,000 parts and 5,000,000 rows (`too_large`), at most 64 tables of at most 100 columns. The scratch is emptied.
2. **Load.** Each step reads the manifest again (its SHA-256 must be the planned one) and streams the next parts, at
   most 20 or 8 MiB of them: each part's bytes are counted and hashed as they pass, gunzipped and split into rows that
   go into the scratch in batches of at most 2,000 rows. At the part's end its size, SHA-256 and row count must be the
   manifest's. Nothing is held whole but the manifest. The `evidence/` files come after the tables' parts, as many as
   fit in the 10,000: each is read through and its size and SHA-256 compared.
3. **Check.** When every part is in, each table's row count must equal the manifest's, and SQLite's `quick_check` must
   pass. Then the scratch is wiped.

The scratch is a second StorageState object (`restore-drill`), which runs no Alarm and answers only the drill's calls:
its tables are `drill_t<n>` with untyped columns. A drill so checks that every byte of the backup is there, intact
and loadable row by row; each app's own tests restore its format into its real schema. No backup or copy is ever
changed: a drill only reads.

A provider failure is tried again a minute later from the same part (a part broken mid-read is first dropped from the
scratch, as are the rows of a step that a release cut off), three in a row end the drill as `provider_error`. A passed drill is repeated 30 days later, any other a day
later, or at once when a newer deployment runs (each result keeps the `BUILD_SHA` that ran it), so the release of a fix
proves it within the next Alarm instead of a day later. Logs carry the app, counts and codes
(`{"event":"restore_drill",…}`), never row content.

## Native snapshots

Mail Hero's copy holds its native snapshots instead (`worker/src/drill-snapshot.ts`): each under
`snapshots-v2/<date>/<id>/` with its `manifest.json` written last (format `mailhero.native-backup.v2`), and each
object file once at its own path under the namespace's `objects/`, shared by every snapshot that names it. The drill
takes the newest date folder holding a complete snapshot (of at most 8 on that date, the one whose manifest's
`created_at` is newest; at most the 3 newest dates are tried) and plans every file the manifest names, at most 10,000:
the object files at their shared path, the others under the snapshot's prefix. Each step reads the manifest again as
above and reads the next files through, counting and hashing them; each file's size and SHA-256 must be the
manifest's. Nothing is gunzipped or loaded (the files are database pages and mail objects, which Mail Hero's own
tests restore), so the table counts and `quick_check` have nothing to check and the drill reports no tables or rows.
The durable `ok_backup` records the successful prefix across failed drills. Mail Hero reads it through its
namespace-bound `BackupObjects.provenBackup`. Storage refuses a cleanup that omits that existing manifest as a root.

## Storage's own backup

Storage's primary backup is drilled through the same code as the owner restore. It uses the
apps' shared drill (`@ziyixi/backup-kit` `drill.ts`) on Storage's restore (`worker/src/restore.ts`, the same
`RestoreBackup` runs). StorageState's Alarm job `own_drill` starts a drill in a second StorageState named
`restore-drill-own`, which restores the newest complete backup into its real tables (every part's SHA-256 and row count
against the manifest, every row read back, every table's count verified, as a restore does), then empties itself. That
object answers only the drill's two calls and runs only the restore's steps from its Alarm. The routed object reads it
back every 5 minutes while it runs and keeps the outcome under the KV key `own_restore_drill`: a passed drill is
repeated 30 days later, a failed one (the restore's error code, its start's refusal, or `drill_timeout` after 6 hours)
a day later. A scratch that cannot be reached is asked again 5 minutes later without a failed drill. Logs carry codes,
counts and times (`{"event":"own_restore_drill",…}`).

## Findings and Ops

A drill ends `ok`, or with one reason: `no_backup`, `manifest_invalid`, `manifest_changed`, `format_unsupported`,
`too_large`, `part_missing`, `size_mismatch`, `sha256_mismatch`, `gzip_invalid`, `rows_mismatch`, `row_invalid`,
`count_mismatch`, `integrity_failed`, or `provider_error` and `scratch_error`, which say the drill could not run rather
than that the backup is wrong. Ops reports:

- `restore_drill_failed` (warning): an app's newest drill ended with a finding other than those two, or Storage's own
  drill failed. A drill that ends with one of those two takes back no earlier finding: it stays until a drill runs. A new app's `no_backup` is no finding: its drill waits for the first backup and looks again every day.
  Metric `apps` counts them; `app_<app>` (1) names each app and `reason_<reason>` counts each finding (hyphens as
  underscores, within ops-v1's 12 metrics), so Home's item says which drill failed and why.
- `restore_drill_stale` (warning, the same metrics): an app without a passed drill for 35 days, counted from its first
  drill while it has none, or a new app still without a backup 3 days after its first drill (`reason_no_backup`).
- Counters `drill_<app>_age_hours` cover up to 17 apps alongside 15 other counters (apps with their own monthly drill —
  `mailsort`, `personal-mcp`, `watch` — report `restore_drill_age_hours` on their own Ops status while Storage still
  drills their second copies and raises `restore_drill_failed` / `restore_drill_stale`). A test checks the deployed
  counted set against the 32-counter limit. Storage reports its two drills together. Either can produce a finding and
  the older successful check determines the age when both have passed.

The drill state is the KV key `restore_drill` of StorageState (Storage's own drill: `own_restore_drill`), which its
backup leaves out with the rest of the KV.

## Turning it off

`RESTORE_DRILLS = "on"` in `wrangler.toml` turns the drills on, Storage's own included; any other value stops them and
their Ops part. A drill
writes each restored row once into the scratch (a Durable Object's rows written), about the total row count of every
drilled backup a month.
