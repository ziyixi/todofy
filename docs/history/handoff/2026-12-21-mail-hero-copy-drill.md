# Mail Hero copy restore drill

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: mail-hero, storage
Check: owner: confirm monthly Storage restore drill verifies newest mail-hero-copies snapshot

## Remaining

- Storage's monthly restore drill now reads Mail Hero's native snapshots (`storage/worker/src/drill-snapshot.ts`) and
  checks the newest complete one in `mail-hero-copies` file by file; Storage's Ops status reports
  `drill_mail_hero_age_hours`. Mail Hero's copy is under rolling retention and keeps 7 snapshots
  (`mail-hero/cloudflare/src/native/second-copy.ts` `plan`), so the snapshot a monthly drill proved is retired within
  a week, which `contracts/backup-retention-v1` (`backup.proven-copy`) does not accept for a declared drill.
- Make the copy's retention keep the snapshot Storage's newest passed drill proved (rule 4 of backup-retention-v1:
  Storage keeps that snapshot's prefix through failed drills and hands it to Mail Hero's plan, or refuses to retire
  it), set `pins_proven` for `mail-hero-copy` in `contracts/backup-retention-v1/implementations.json` with its test
  judging `may_delete_pinned`, then replace the `pending` opt-out of `[platform.restore_drill]` in
  `mail-hero/app.toml` with `by = "storage"` and archive this file in the same PR.

## Evidence

`python3 tools/service-catalog/completeness.py` lists every capability that is still pending and the handoff it names;
`bazel test //contracts/backup-retention-v1:gate_test` fails with `backup.proven-copy` for Mail Hero while the drill is
declared and the copy does not pin.

## Disposition

Storage now exposes the durable successful drill prefix. Mail Hero keeps the corresponding manifest and shared objects. The monthly live observation remains in storage-backup-live-checks.
