// Written by tools/service-catalog/catalog.py from the [[signals]] cards of app.toml and its plugins. Do not edit.
export const SIGNALS = {
  backup_failed: 'later',
  backup_stale: 'later',
  backup_verify_due: 'later',
  backup_verify_failed: 'later',
  delivery_failed: 'now',
  guard_shed: 'nothing',
  maintenance_mode: 'now',
  restore_drill_failed: 'later',
  restore_drill_stale: 'later',
  second_copy_failed: 'later',
  second_copy_missing: 'later',
  second_copy_stale: 'later',
  source_unavailable: 'now',
  status_unavailable: 'now',
  subscription_rejected: 'now',
} as const;
