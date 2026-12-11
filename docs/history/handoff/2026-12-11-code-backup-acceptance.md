# Code backup: first live run

Branch: none
Status: merged
Archived: 2026-12-11

The daily code backup (`tools/code-backup`, archived as `docs/history/handoff/2026-12-11-code-backup.md`) merged; its
first upload needs Storage's release with the derived Worker secret `CODE_BACKUP_KEY`.

Storage's release with it went out on main around 11:50 UTC on 12-11. The first dispatched upload then
failed at once with `secret_missing`: the Fleet report key is a `production` environment secret, so the upload job
now runs in that environment with `deployment: false` (no deployment record; release receipts filter on
`task=deploy:<app>` anyway), and branch pushes run a separate dry-run job outside it.

## Accepted 2026-12-11

1. The dispatched `Code backup` upload on `main` (after the environment fix) ended `done` in 85 s: both repositories
   in full (863 refs), 76 release assets uploaded, 149 MB, and the drill from Storage reads passed.
2. Home's 18:30 UTC round read Storage's `code_backup_age_hours` 0 and `code_drill_age_hours` 0, with neither
   `code_backup_stale` nor `code_drill_stale`.
