// Written by tools/service-catalog/catalog.py from the [[signals]] cards of app.toml and its plugins. Do not edit.
export const SIGNALS = {
  backup_failed: 'later',
  backup_stale: 'later',
  guard_shed: 'nothing',
  maintenance_mode: 'now',
  op_paused: 'nothing',
  restore_drill_failed: 'later',
  restore_drill_stale: 'later',
  scheduler_stale: 'now',
  second_copy_failed: 'later',
  second_copy_missing: 'later',
  second_copy_stale: 'later',
  status_unavailable: 'now',
  watches_broken: 'now',
} as const;
