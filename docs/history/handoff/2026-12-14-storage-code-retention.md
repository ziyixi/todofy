# Storage retires old code backups by rule; Home's cleanup approval goes

Branch: claude/project-thread-fjyg97
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Owner decision 2026-12-14 ("全自动吧"), second step: every Storage cleanup runs by rule, and nothing on Home approves
  one. `code-copies` joins `BACKUP_ROLLING_RETENTION` (`storage/wrangler.toml`); the private copy stays out: its
  drills now restore from Storage's copy too (private pull request, pinned here), but its primary store keeps every
  backup, so pruning only the copy would save nothing.
- `storage/worker/src/code-retention.ts`: the `retention` job's planner for the code backup. A run folder
  `backups/<YYYY-MM>/<stamp>/` with a `manifest.json` is complete; the drill-proven run is the newest
  `drills/<YYYY>/<stamp>.json` marker's. It keeps the newest 7 complete runs and the proven one, retires only runs older
  than the proven one and 2 days old (manifest first), never a file a staying run's manifest names (bundle parts live
  in older folders), and `assets/<sha256>` objects no staying manifest names once 2 days old. No proven run, the proven
  run gone, or more staying manifests than it reads (60) retires nothing. `copy-retention.ts` gained a per-namespace
  `planner` hook and `startPlan`; registered as `storage-code-copy` in
  `contracts/backup-retention-v1/implementations.json`, whose contract test runs every Lean case.
- Home's `cleanup_by_manifest` operation is gone: `storage/app.toml`, the generated registry and `op-runs.ts`,
  Storage's `cleanupByManifest`, and Home's guard for it (`VERIFIED_OPS`, `verification_missing`, the verification
  hook). Only `restore_trash` stays on Home. The private ops catalog dropped the operation in its own pull request,
  merged first; this branch pins it.
- Tests moved from the dropped operation to BackupObjects `retire` (runtime cleanup and CPU tests); shared fakes in
  `storage/worker/test/retention-fakes.ts`.
- Docs: root and Storage AGENTS, Storage README, `storage/docs/code-backup.md`, `tools/code-backup/README.md`,
  `docs/backup-second-copies.md`, ops-v1 README and IMPLEMENTATION, Home design.

## After release

- Storage's first `retention` job for `code-copies` runs within a day: Storage's console shows a `rolling-*` batch once
  more than 7 complete runs older than the proven one are 2 days old; Ops shows no `copy_retention_failed`.
