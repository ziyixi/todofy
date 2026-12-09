# Restore drills

A backup that was never restored is a guess. Once a month Storage restores the newest backup of every app whose second
copy it holds, and its own, into an empty scratch database and checks it against the backup's manifest
(`worker/src/drill.ts`). Ops reports the outcome per app, and Home shows a failed or overdue drill as a warning on
Storage's tile.

## What is drilled

- **Each second copy in Dropbox.** Every app in `BACKUP_OBJECT_CALLERS` but `private-backup` (the private application's
  copy is an encrypted repository, which it drills itself every month). A copy lives in the app's namespace
  (`<app>-copies`) under the same keys as in the app's own bucket; the drill takes the newest `backups/<job start>/`
  folder whose `manifest.json` is there (a copy writes its manifest last).
- **The VPS's backup.** Once its first backup committed, the newest in `vps-copies` as the app `vps`
  ([VPS backup](vps-backup.md)).
- **Storage's own backup.** From its bucket `storage-backups`, the backup `latest.json` names.

The apps' backup formats share one shape, which is all a drill relies on: a manifest with a `format` of the form
`<name>-v<n>`, a `tables` list (at the top, or under the one key that holds it, as Tasks' `tasks` and the links app's
`links`), each table with its `columns` and `parts` of `{key, rows, bytes, sha256}`, and Personal MCP's `kv` family of
`[key, value]` rows. A part is gzip text, one JSON array per line, as wide as its table's columns; a value is null, a
number, a string, `{"blob": base64}`, `{"base64": base64}` (Watch) or `{"real": "Infinity"}`.

## How a drill runs

StorageState's Alarm runs the drill as one more job beside the backup, the object scan and a manifest cleanup
(`worker/src/schedule.ts`): one bounded step per invocation, never during a restore.

1. **Plan.** The newest complete backup's manifest is read (at most 8 MiB) and planned: every table, every part, at most
   10,000 parts and 5,000,000 rows (`too_large`), at most 64 tables of at most 100 columns. The scratch is emptied.
2. **Load.** Each step reads the manifest again (its SHA-256 must be the planned one) and streams the next parts, at
   most 20 or 8 MiB of them: each part's bytes are counted and hashed as they pass, gunzipped and split into rows that
   go into the scratch in batches of at most 2,000 rows. At the part's end its size, SHA-256 and row count must be the
   manifest's. Nothing is held whole but the manifest.
3. **Check.** When every part is in, each table's row count must equal the manifest's, and SQLite's `quick_check` must
   pass. Then the scratch is wiped.

The scratch is a second StorageState object (`restore-drill`), which runs no Alarm and answers only the drill's calls:
its tables are `drill_t<n>` with untyped columns. A drill so checks that every byte of the backup is there, intact
and loadable row by row; each app's own tests restore its format into its real schema. No backup or copy is ever
changed: a drill only reads.

A provider failure is tried again a minute later from the same part (a part broken mid-read is first dropped from the
scratch), three in a row end the drill as `provider_error`. A passed drill is repeated 30 days later, any other a day
later. Logs carry the app, counts and codes (`{"event":"restore_drill",…}`), never row content.

## Findings and Ops

A drill ends `ok`, or with one reason: `no_backup`, `manifest_invalid`, `manifest_changed`, `format_unsupported`,
`too_large`, `part_missing`, `size_mismatch`, `sha256_mismatch`, `gzip_invalid`, `rows_mismatch`, `row_invalid`,
`count_mismatch`, `integrity_failed`, or `provider_error` and `scratch_error`, which say the drill could not run rather
than that the backup is wrong. Ops reports:

- `restore_drill_failed` (warning, metric `apps`): an app's newest drill ended with a finding other than those two.
- `restore_drill_stale` (warning, metric `apps`): an app without a passed drill for 35 days, counted from the first
  drill while it has none.
- Counters `restore_drill_passed_apps`, `restore_drill_failed_apps` and `drill_<app>_age_hours`.

The drill state is the KV key `restore_drill` of StorageState, which its backup leaves out with the rest of the KV.

## Turning it off

`RESTORE_DRILLS = "on"` in `wrangler.toml` turns the drills on; any other value stops them and their Ops part. A drill
writes each restored row once into the scratch (a Durable Object's rows written), about the total row count of every
drilled backup a month.
