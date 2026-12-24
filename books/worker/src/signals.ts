// Written by tools/service-catalog/catalog.py from the [[signals]] cards of app.toml and its plugins. Do not edit.
export const SIGNALS = {
  access_not_configured: 'now',
  backup_failed: 'later',
  backup_stale: 'later',
  conversion_stuck: 'now',
  maintenance_mode: 'now',
  second_copy_failed: 'later',
  second_copy_missing: 'later',
  second_copy_stale: 'later',
  status_unavailable: 'now',
} as const;
