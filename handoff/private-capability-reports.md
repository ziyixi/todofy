# Home watches the private apps' declared capabilities

Branch: claude/project-thread-e2j4ib
Status: in-progress
Updated: 2026-12-10

## Why

- Home's `capability_unreported` (design §5.5) followed the public apps only: their rows are generated into
  `capability-report.ts`. A private app declares the same `[platform]` capabilities, but nothing told Home where its
  status reports them.

## Done

- Home's private catalogue takes an optional `capabilities` list (at most 24 rows: source, capability, from, counter).
  Each row's source is one of the registration's entries and its `from` an entry whose probe Home reads as an ops-v1
  status (`body = "ops_v1"`); anything else refuses the catalogue. `HomeCatalog.capabilities` is the public rows plus
  these, and HomeState's clocks and digest follow it.
- `.github/scripts/private_catalog.py generate` adds the rows after the private revision writes its catalogue, so every
  path that makes one (Home's release, the private gate, reconcile) carries them with the Home code that reads them:
  `completeness.private_capabilities` reads each private app.toml's `[platform]` and the app's entries (id = the app's
  directory or starts with it and `-`), and `catalog.private_capability_reports` gives `last_backup_at`,
  `second_copy_at_ms` and `restore_drill_age_hours` from the app's one ops-v1 status entry. Today that is one private
  service's three; the apps without such an entry have nothing Home can watch.

- The private pin moves to the commit whose service status also reports `restore_drill_age_hours` (the parent's
  convention for an app's own drill) beside its own drill counters.

## After merge

- That service's status ships with its own release dispatch (`Private operations`, after main's CI gate is green and
  no Private lane runs); until then Home's drill clock for it runs and would warn after 35 days.
- Check: Home's ops view keeps no `capability_unreported` for a private source while its status reports the evidence.

## Checks

- Local: Bazel `private-catalog_test`, `digest_test`, `capability-report_test`, `runtime_private-catalog_test`
  (a private app's unreported backup raises the item), `lint`, typechecks; `pytest tools/service-catalog/tests` and
  `.github/scripts/test_private_catalog.py`, `docs_audit.py`; the rows for the current private checkout (3, 286 bytes).
