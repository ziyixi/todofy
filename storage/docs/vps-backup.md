# The VPS backup

The VPS keeps one SQLite database of the platform's services that nothing else holds: Newsletter's (its runs, editions,
feedback and delivery ledger; the owner's notes hold only copies of its materials and editions). Once a day the
`platform-backup` CronJob (`platform/k3s/platform/backup.yaml`) writes it, in the shared backup format, into Storage's
namespace `vps-copies`. Backups made up to 2026-12-22 also hold the platform's own ledger (`platform/…`: the receipts of
the retired operations channel and the releases a daemon made before Flux). Storage reports a missing backup, copies
each one into its own R2 bucket ([the second copy](#the-second-copy)) and drills the newest one monthly, as it does for
every other copy it holds.

## The job

`platform job platform-backup` (`platform/go/backup`) is due at 18:20 UTC, after the usual morning edition, so the
database includes that delivery. The CronJob looks every hour, so a run that was missed or cut off is made up for ([jobs](../../docs/jobs.md)):

1. **Snapshot.** Each database is opened read-only and copied with SQLite's online backup API into the job's folder on
   the platform's volume, a page batch at a time, so the live writer is never held for long and the copy is consistent
   (WAL included). A run that was cut off goes on from the same copy.
2. **Export.** Every table of the snapshot becomes gzip parts of JSON-array rows (a rowid table's rows lead with their
   rowid), at most 8 MiB of rows a part: `backups/<job start>/<database>/<table>/<n>.ndjson.gz`. The manifest
   (`vps-backup-v1`) names each database's schema (every CREATE statement), `user_version` and AUTOINCREMENT sequences,
   and each table (`<database>/<table>`) with its columns, rows and parts of `{key, rows, bytes, sha256}`.
3. **Upload.** The objects go to `POST /api/storage/v1/content` in create-only batches of at most 32 objects and
   24 MiB, the manifest last and alone, so a prefix without `manifest.json` is incomplete. A batch refused as retryable
   (429, 5xx, no answer) is sent again as it is, at most four times: Storage reuses an object that already holds the
   same bytes.

It logs through the shared job kit (`packages/go-jobkit`, job `platform-backup`): a `started` line, then `done` with
counts or `failed` with a fixed code, each with `duration_ms`, and never a value, a path value or a key.

## The key

The job authenticates as an ordinary application key, `sto_` and 43 characters, that no owner console made: it is
HKDF-SHA256 of the Fleet report key, which the VPS already holds for the observer, under the info string
`todofy storage vps-backup v1`. Storage's deploy (`storage/deploy/deploy-vars.mjs`) derives the same key from the same
input and uploads only the result, as the Worker secret `VPS_BACKUP_KEY`; Storage never holds the Fleet key, and the
Fleet key cannot be recovered from the derived one. While the Fleet key changes, the GitHub secret
`FLEET_REPORT_HMAC_KEY_PREVIOUS` holds the key being replaced: the deploy derives `VPS_BACKUP_KEY_PREVIOUS` from it the
same way, and Storage admits either key beside a configured current one. Unset, the deploy clears that slot (one space,
which admits nothing). Fleet accepts reports signed with `REPORT_HMAC_KEY_PREVIOUS` under the same rule.

The key reaches the namespace `vps-copies` only, and only to create objects in batches, stat, list and read them: a
replacing PUT is refused with 403. Like every write, nothing it does can delete or overwrite an object. It reads so that
a new server restores its own backups (below); the VPS holds that data anyway.
The namespace starts in tier A, as BackupObjects' namespaces do. Without the secret, no such key exists.

## What Storage reports

- `vps_backup_age_hours`: hours since a batch last committed a backup's `manifest.json`.
- `vps_backup_stale` (warning, metric `has_backup`): no backup committed for 36 hours, counted from the first time
  Storage saw the key before the first backup. Home shows it on Storage's tile.
- Once the first backup committed, the monthly [restore drill](restore-drill.md) restores the newest one as the app
  `vps` (`drill_vps_age_hours`).

## The second copy

Dropbox holds the backups; Storage keeps a second copy with another provider, in its own R2 bucket `storage-backups`
(`worker/src/vps-copy.ts`). When a batch commits a backup's `manifest.json`, StorageState's Alarm copies the newest
complete backup of `vps-copies` into the bucket under the same keys behind `vps-copies/`: the parts in bounded steps,
each streamed from Dropbox into R2 with its size and SHA-256 checked against the manifest (R2 checks the SHA-256 too),
then the manifest, so a prefix without it is incomplete. It keeps the newest 7 complete copies and the one the newest
passed drill proved, and deletes older and abandoned ones there; nothing in Dropbox is changed. A failed step is tried
again from the same part, a minute later, waiting twice as long each time up to 6 hours; without a commit it looks again
daily. Storage's own backups (`backups/`, `latest.json`) share the bucket and never see these keys.

Ops reports `vps_copy_age_hours` (hours since the newest copy completed) and the warning `vps_copy_stale` (metric
`has_copy`) once a newer backup has waited 3 days for its copy. Both need the VPS backup key and the bucket.

The [KV store](../../kv-store/README.md)'s backups in `kv-copies` are copied into the same bucket behind `kv-copies/`
(`worker/src/kv-copy.ts`): each `objects/<sha256>` once, then the manifest that names it. The newest 7 base manifests and
the drill-proven one stay, with their deltas and every object they name. Ops reports `kv_copy_age_hours` and
`kv_copy_stale` under the same 3-day rule.

## Restore

**A new server restores itself.** The VPS installer (`tools/vps-bootstrap/install.py`) runs `platform restore`
once, before any workload starts, as a Job made from this CronJob's own pod (image, derived key, volumes): when
Newsletter's database is absent, it lists `vps-copies`, takes the newest `backups/<time>/` whose manifest is there,
downloads the manifest and that database's parts (each checked by size and SHA-256), rebuilds the database next to its
place and moves it in. A database that is there is never read or replaced; with no backup recorded the service starts
empty; a WAL or journal without its database, or any failure, stops the install.

**By hand**, download the newest complete `backups/<time>/` folder of `/namespaces/vps-copies/` from the Dropbox App folder, then
on any machine with the repository (both folders as absolute paths):

```sh
bazel run //platform/go/cmd/platform -- rebuild <download> backups/<time>/ <target>
```

Without Dropbox, download the same folder from the second copy instead: each key is `vps-copies/<key>` in the bucket
`storage-backups` (`npx wrangler r2 object get storage-backups/vps-copies/<key> --remote --file <download>/<key>`, first
for the manifest, then for each part it names).

The restore checks every part's size, SHA-256 and row count, rebuilds `<target>/<database>.sqlite3` (tables, rows with
their rowids, sequences, indexes, triggers, views, `user_version`), checks the counts again and runs `PRAGMA
integrity_check`. It never replaces a file: put a restored database in place only with its service stopped
([rebuild](../../docs/rebuild.md)).
