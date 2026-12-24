// Written by tools/service-catalog/catalog.py from the [[signals]] cards of app.toml and its plugins. Do not edit.
export const SIGNALS = {
  archive_late: 'later',
  backup_failed: 'later',
  backup_stale: 'later',
  ingest_not_configured: 'now',
  ingest_silent: 'now',
  maintenance_mode: 'now',
  second_copy_failed: 'later',
  second_copy_missing: 'later',
  second_copy_stale: 'later',
  status_unavailable: 'now',
} as const;
