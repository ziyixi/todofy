# Code backup to Dropbox

Branch: claude/project-thread-o8uivo
Status: in-progress
Updated: 2026-12-11

Owner ask 2026-12-11: everything lives only on GitHub (code, releases, generated artifacts); keep a regular copy in
Dropbox in case GitHub fails. Measured then: this repository's mirror bundle 82.5 MB (653 refs incl. pull request
heads), the private one 31 MB, 35 releases with 68 assets (2.5 MB), 471 + 254 pull requests, no issues.

## Done on this branch

- `tools/code-backup/` (job `code-backup`, [README](../tools/code-backup/README.md)): weekly full and daily
  incremental `git bundle` of every ref of both repositories, this repository's GitHub records and release assets,
  `restore.py` in every backup folder, manifest last, then a drill that restores from Storage reads and writes
  `drills/<year>/<time>.json` only on success. Dry-run mode on every branch push.
- `.github/workflows/code-backup.yml`: daily 10:47 UTC and dispatch on `main` upload; pushes dry-run. No new
  secrets: `GITHUB_TOKEN`, the private checkout's deploy key, and a Storage key derived from the Fleet report key.
- Storage: fixed client `code-backup` for `code-copies` (create/stat/list/get only, tier A), Worker secret
  `CODE_BACKUP_KEY` derived in `deploy-vars.mjs`, counters `code_backup_age_hours`/`code_drill_age_hours`, warnings
  `code_backup_stale` (36 h) and `code_drill_stale` (8 days) ([storage/docs/code-backup.md](../storage/docs/code-backup.md)).
- Home: `code-backup.yml` in `ACTIONS_WORKFLOWS` (`actions_code_backup_failed`), labels and guidance for the codes.

Local evidence: a dry-run against both real repositories (full, then unchanged/incremental) passed its drill; the
standalone `restore.py` rebuilt both mirrors with every ref and asset, and the restored `main` matched GitHub's.

## After merge

1. Storage's release uploads `CODE_BACKUP_KEY` (drift-desired lists it as a deploy secret).
2. Dispatch `Code backup` on `main` once; it must end `done` with both repositories and a passed drill.
3. Home: Storage shows `code_backup_age_hours` and `code_drill_age_hours` near 0, no `code_backup_stale`.
