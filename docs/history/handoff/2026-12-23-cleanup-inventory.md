# Audit backup deletion helpers independent of file names

Branch: codex/cleanup-inventory
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Completed

- Extended `.github/scripts/test_backup_cleanups.py` to detect `deleteKeys(` and `deleteUnder(` calls in apps with
  `[platform.backup]` regardless of filename.
- Audited and recorded the three non-backup deleters surfaced by the expanded check (`books/worker/src/chores.ts`,
  `mail-hero/worker/src/pipeline-common.ts`, `mail-hero/worker/src/pipeline-content.ts`) in
  `contracts/backup-retention-v1/implementations.json`.
