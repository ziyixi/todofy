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
finds the newest backup and drills it. The namespace starts in tier A. Nothing is retired from it: a backup is a few
MB a day and a full bundle a week.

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
backup folder ([restore](../../tools/code-backup/README.md#restore)).
