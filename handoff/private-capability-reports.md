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
- `catalog.private_capability_reports(block, entries)` gives the private release the rows from an app's `[platform]`
  and its registration: `last_backup_at` for any backup, `second_copy_at_ms` for its namespace copy,
  `restore_drill_age_hours` for its own drill; none for an app without an ops-v1 status entry.

## Order

1. This PR merges and its Private lane releases Home (an older Home refuses a catalogue with `capabilities`).
2. The private repository's catalogue writer adds the rows, and each reporting app's status reports the conventional
   counters; then the parent's pin and a private release.
3. Check: Home's ops view has no `capability_unreported` for a private source while its status reports the evidence.

## Checks

- Local: Bazel `private-catalog_test`, `digest_test`, `capability-report_test`, `runtime_private-catalog_test`
  (a private app's unreported backup raises the item), `lint`, typechecks; `pytest tools/service-catalog/tests`,
  `docs_audit.py`.
