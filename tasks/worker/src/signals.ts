// Written by tools/service-catalog/catalog.py from the [[signals]] cards of app.toml and its plugins. Do not edit.
export const SIGNALS = {
  backup_failed: 'later',
  backup_stale: 'later',
  backup_verify_due: 'later',
  backup_verify_failed: 'later',
  gtd_stale: 'now',
  mac_app_behind: 'later',
  maintenance_mode: 'now',
  second_copy_failed: 'later',
  second_copy_missing: 'later',
  second_copy_stale: 'later',
  status_unavailable: 'now',
} as const;
