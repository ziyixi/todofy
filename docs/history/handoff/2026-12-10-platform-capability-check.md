# Every app declares its platform capabilities, and CI checks them

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- `tools/service-catalog/catalog.py` reads each app.toml's `[platform]` (profile, state, backup, second copy, restore
  drill, switcher, VPS volumes, held credentials) into `catalog.platform`; a malformed block fails the catalog itself.
- `tools/service-catalog/completeness.py` checks every app against the profile matrix and the wiring: R2 backup
  bindings, the VPS backup CronJob and the databases it names, archive contracts, Storage `BackupObjects` bindings and
  `BACKUP_OBJECT_CALLERS`, Storage's drill reach, `restore_drill_*` signals, switcher rows, k3s volume claims, and that
  a `pending` opt-out names an open handoff. The reverse direction finds unowned backup buckets, copy bindings, Storage
  callers, switcher rows, backup CronJobs, backed-up databases and volumes. `--vault-checklist` prints the names a
  rebuild needs from outside the account.
- `//tools/service-catalog:completeness_test` (in `:check`) runs it on the repository and on synthetic apps for each
  finding and each refused shape. The repository audit's bridge (`.github/scripts/test_service_catalog.py`) leaves this
  module out: its staging holds no Markdown, and the pending rule reads the open handoffs.
- All 17 public app.toml files declare `[platform]`; the six known gaps are `pending` on
  `handoff/mail-hero-second-copy.md` and `handoff/platform-capability-gaps.md`.
- docs/service-catalog.md "Platform capabilities".

## Evidence

Locally: `python3 tools/service-catalog/completeness.py` reports 17 apps and 0 findings; the catalog and completeness
unit tests pass under `python3 -m unittest`.

## After release

The app.toml files ship inside each app's release archive, so this merge releases every app once with unchanged code.
Later steps (generated lists, private apps, the runtime check in Home) build on `catalog.platform`.
