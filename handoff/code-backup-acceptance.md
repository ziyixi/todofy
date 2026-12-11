# Code backup: first live run

Branch: none
Status: follow-up
Updated: 2026-12-11

The daily code backup (`tools/code-backup`, archived as `docs/history/handoff/2026-12-11-code-backup.md`) merged; its
first upload needs Storage's release with the derived Worker secret `CODE_BACKUP_KEY`.

Storage's release with it went out on main around 11:50 UTC on 12-11. The first dispatched upload then
failed at once with `secret_missing`: the Fleet report key is a `production` environment secret, so the upload job
now runs in that environment with `deployment: false` (no deployment record; release receipts filter on
`task=deploy:<app>` anyway), and branch pushes run a separate dry-run job outside it.

## Remaining

1. A dispatched `Code backup` run on `main` ends `done` (mode `upload`) with both repositories and a passed drill.
2. Home: Storage reports `code_backup_age_hours` and `code_drill_age_hours` near 0 and no `code_backup_stale` or
   `code_drill_stale`; `/namespaces/code-copies/` holds the run's folder, `assets/` and a `drills/` marker.
