# The code backup

Both code repositories, their releases and this repository's GitHub records live only on GitHub. Once a day the
workflow `.github/workflows/code-backup.yml` writes all of it, as git bundles and gzip JSON, into Storage's namespace
`code-copies`, then restores what it wrote from Storage to prove it. The job, the layout, the manifest and the restore
are described in [tools/code-backup](../../tools/code-backup/README.md); this page is Storage's side.

## The key

The workflow authenticates as an ordinary application key, `sto_` and 43 characters, that no owner console made: it is
HKDF-SHA256 of the Fleet report key, which the workflow already holds as a GitHub secret, under the info string
`todofy storage code-backup v1`. Storage's deploy (`storage/deploy/deploy-vars.mjs`) derives the same key from the same
input and uploads only the result, as the Worker secret `CODE_BACKUP_KEY`, exactly as it does for the
[VPS backup](vps-backup.md) key under its own info string: the two keys differ and neither reaches the other's
namespace. Without the secret, no such key exists. While the Fleet key changes, the deploy derives
`CODE_BACKUP_KEY_PREVIOUS` from `FLEET_REPORT_HMAC_KEY_PREVIOUS` the same way, under the same rule as the
[VPS backup's](vps-backup.md) previous key.

The key reaches the namespace `code-copies` only, and only to create objects in batches, stat, list and read them: a
replacing PUT is refused with 403, and nothing it does can delete or overwrite an object. It reads so that the job
finds the newest backup and drills it. The namespace starts in tier A.

## Retention

Old runs leave by rule, with no approval per run (owner 2026-12-14): `code-copies` is in `BACKUP_ROLLING_RETENTION`,
and the Alarm's `retention` job plans it once a day (`worker/src/code-retention.ts`, registered with
[backup-retention-v1](../../contracts/backup-retention-v1/README.md) as `storage-code-copy`). A run's manifest names
bundle parts in earlier run folders (the week's full bundle under its incremental ones, or the previous bundles when no
ref moved), its GitHub records and the shared `assets/<sha256>`, so a folder cannot simply go with its manifest. A
plan:

1. keeps the newest 7 complete runs and the run the newest drill marker proved (every run drills itself, so normally
   the newest);
2. reads the manifest of every complete run that stays (kept, newer than the proven run or under 2 days old) and
   collects every key they name;
3. retires, from each run folder older than the proven run and at least 2 days old, the files no staying manifest
   names (its manifest first), and each asset at least 2 days old that none names.

Nothing leaves without a drill marker, or while a staying manifest cannot be read (`manifest_unreadable`, tried again
an hour later; three failures in a row raise `copy_retention_failed`). Drill markers stay. Every plan then goes
through the [manifest cleanup](../README.md#manifest-cleanup): roots and entries checked again, a move into the
namespace's trash, and deletion only after 14 days. The namespace so holds about a week of runs, with the full bundle
they build on, plus two weeks in the trash.

## What Storage reports

`worker/src/code-backup.ts` watches the key's committed batches:

- `code_backup_age_hours`: hours since a batch last committed a run's `backups/<month>/<time>/manifest.json`.
- `code_drill_age_hours`: hours since a batch last committed `drills/<year>/<time>.json`, which the job writes only
  after the restore of that run passed.
- `code_backup_stale` (warning, metric `has_backup`): no run committed for 36 hours, counted from the first time
  Storage saw the key before the first run.
- `code_drill_stale` (warning, metric `has_drill`): no drill passed for 8 days, counted the same way.

Home shows both warnings on Storage's tile, and warns separately when the workflow's newest run on `main` failed
(`actions_code_backup_failed`). Storage's monthly [restore drill](restore-drill.md) does not cover this namespace: the
job drills every run itself.

## Restore

Download `/namespaces/code-copies/` from the Dropbox App folder and run the `restore.py` that sits in the newest
backup folder ([restore](../../tools/code-backup/README.md#restore)). The kept runs are the last week's; an older run
is in `.storage-trash/` for 14 days after it leaves.
