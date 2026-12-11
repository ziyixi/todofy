# Code backup: first live run

Branch: none
Status: follow-up
Updated: 2026-12-11

The daily code backup (`tools/code-backup`, archived as `docs/history/handoff/2026-12-11-code-backup.md`) merged; its
first upload needs Storage's release with the derived Worker secret `CODE_BACKUP_KEY`.

## Remaining

1. Storage deploy on `main` succeeded after the merge (drift-desired lists `CODE_BACKUP_KEY` as a deploy secret).
2. A dispatched `Code backup` run on `main` ends `done` (mode `upload`) with both repositories and a passed drill.
3. Home: Storage reports `code_backup_age_hours` and `code_drill_age_hours` near 0 and no `code_backup_stale` or
   `code_drill_stale`; `/namespaces/code-copies/` holds the run's folder, `assets/` and a `drills/` marker.
