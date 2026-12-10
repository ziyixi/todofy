# Every app signal has its Chinese label in Home

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- `dashboard/web/src/lib/labels.ts`: labels for Storage's `restore_drill_failed`, `restore_drill_stale` and
  `vps_backup_stale`, Fleet's three `cluster_*` codes, and one rule for Fleet's `daemon_<service>_<state>` codes. Home
  showed all of these raw.
- `labels.test.ts` reads the generated registry (every entry's `app_only_signals` from app.toml) and fails on a code
  without a label, so a new signal cannot reach Home unnamed.
- docs/service-catalog.md "Platform capabilities": the label rule.

## After release

Home's Storage and Fleet details name these signals in Chinese when they occur.
