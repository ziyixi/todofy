# Mail Hero second copy with a rolling retention

Branch: claude/project-thread-x003io
Status: merged
Archived: 2026-12-10

## Why

- Mail Hero's second copy was implemented but unbound: its namespace would have kept the mail Mail Hero's own
  retention deletes. The owner chose (2026-12-10) an automatic rolling retention for this namespace only: keep the
  newest seven snapshots, older ones through Storage's trash and grace period, no approval per run.

## Done

- Storage: BackupObjects `retire(manifest id)` starts a manifest cleanup for a namespace that
  `BACKUP_ROLLING_RETENTION` lists (today `mail-hero-copies`); it switches that namespace's cleanup on, every later
  check, the trash and the grace period are the existing cleanup's. Refusals `RETENTION_NOT_ALLOWED`,
  `MANIFEST_REUSED`, `BUSY`, `NOT_CONFIGURED`.
- Mail Hero (`second-copy.ts`): a daily retention job, only while the copy is idle with the newest snapshot copied,
  keeps the newest seven complete snapshots and retires older snapshot files and object files no kept manifest names,
  through one cleanup manifest (at most 1,000 entries, 256 KiB). A copy that runs meanwhile drops the job; Storage
  busy retries within the hour with the same manifest; a lost answer counts as retired.
- Bound: `BACKUP_COPIES` in `mail-hero/wrangler.toml`, the pair in Storage's `BACKUP_OBJECT_CALLERS`,
  `[platform.second_copy] namespace = "mail-hero-copies"`.
- Storage's monthly drill leaves Mail Hero out (`DRILL_EXCLUDED`): it cannot read the native snapshot layout. The
  completeness check now refuses `by = "storage"` for an excluded caller; the drill stays pending on
  `handoff/mail-hero-copy-drill.md`.

## Evidence

- `//storage/worker/test:unit_test`, `//storage/worker/test:runtime_test`, `//mail-hero/cloudflare/test:second-copy_test`
  and `//tools/service-catalog:completeness_test`.

## After release

- The first copy creates every object file once; the first retention runs once eight complete snapshots are there.
  Storage's console shows each retention batch on the `mail-hero-copies` card.
