# Storage plans rolling retention for every second copy

Branch: claude/project-thread-fjyg97
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Owner decision 2026-12-14: old backup copies leave every second copy by rule, with no approval per run on Home.
  `BACKUP_ROLLING_RETENTION` (`storage/wrangler.toml`) now lists every public second copy, `kv-copies` and
  `vps-copies`; `.github/scripts/test_wrangler_configs.py` requires a new app's copy to join it. The private copy
  (no drill proves it) and `code-copies` (cross-folder bundles) stay out.
- `storage/worker/src/copy-retention.ts`: the Alarm's new `retention` job (`schedule.ts`) plans one namespace in the
  shared `backups/<job start>/` layout a day, and at once after a drill proves another backup. It keeps the newest 7
  complete backups and the drill-proven one, retires only folders older than the proven one and 2 days old (manifest
  first), and Watch's `evidence/` copies that no staying backup's manifest names and are 2 days old. No proven backup,
  or the proven one gone, retires nothing. Storage writes `.storage-cleanup/rolling-<time>.json` itself and starts the
  existing manifest cleanup (checks, 14-day trash, purge); BackupObjects `retire` is refused there
  (`RETENTION_NOT_ALLOWED`). Mail Hero and the KV store keep their own planners.
- Ops: warning `copy_retention_failed` (3 failed plans in a row), counter `copy_retention_retired`; Home label added.
- Registered as `storage-copy` in `contracts/backup-retention-v1/implementations.json`; its contract test runs every
  case Lean exports.
- `kv-store/src/kv_store/sync.py`: an incomplete manifest leaves only once its key's time is 2 days old, an
  unreferenced object only once every plan for 2 days found it unreferenced (ledger
  `<data-dir>/.cleanup-unreferenced.json`).
- Rules and docs: root and Storage AGENTS, Storage README ("Rolling retention"), `docs/backup-second-copies.md`, each
  app's backup doc.

## After release

- Storage's first `retention` jobs run at once for each listed namespace with a passed drill; Storage's console shows
  each `rolling-*` batch, and Ops reports `copy_retention_retired` with no `copy_retention_failed`.
- Left open: a Watch evidence copy that a copy job running during a batch finds in place and names again, while the
  batch moves it (the same narrow window Mail Hero's retention documents). The next drill would report it.
