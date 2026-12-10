# Mail Hero second copy: hold another lineage's snapshots

Branch: claude/project-thread-x003io
Status: merged
Archived: 2026-12-10

## Done

- Mail Hero's rolling retention (`cloudflare/src/native/second-copy.ts`) no longer retires another lineage's
  snapshots at once. After a move to a new account (or a coordinator that lost its state) the namespace still holds the
  old snapshots, and the new account's first seven would have retired them within a week, the old mail's only copy.
  A plan that would retire a snapshot now reads the copied manifest's `cut_seq` (from `BACKUP_STORE`) and the newest
  retired manifest's (BackupObjects `get`); the intake sequence only grows, so a higher one there, or one it cannot
  read, holds the retention for 60 days from the first such plan (`lineage_changed` / `lineage_unchecked`, state
  `held` in `second_copy_retention`). Then it retires as before, into Storage's trash for its grace period. A plan with
  nothing to retire clears the hold.
- Ops: the coordinator's status carries `second_copy_retention` (code and end) with the binding; Mail Hero reports
  `second_copy_retention_held` (warning; `lineage_changed` or `lineage_unchecked`, `hold_days_left`). Home: the
  catalog's `app_only_signals` (generated registry), its label, metric labels and guidance.
- Docs: `mail-hero/docs/native-backup.md`, `docs/backup-second-copies.md` rolling retention, `docs/rebuild.md` data
  section, ops-v1 README and IMPLEMENTATION, Mail Hero AGENTS.

## Remaining

- After merge (Storage's `get` already live from the pull-back change): the next daily retention plan logs `retired`
  or `nothing`, never `lineage_unchecked`, and Home shows no `second_copy_retention_held` for Mail Hero.
- Mail Hero and Todofy still have no pull-back into an empty bucket.

## Evidence

- Local: `//mail-hero:check` passes but `//mail-hero/deploy:bundle_budget_test`, which does not build in a cloud
  container (wrangler's log directory); `second-copy_test` 13 tests including the new hold cases; Home's
  `//dashboard/web/src:all`, `//dashboard/web:lint`, `//dashboard/worker/test:all`; `//tools/service-catalog:all`.
