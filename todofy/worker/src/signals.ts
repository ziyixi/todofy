// Written by tools/service-catalog/catalog.py from the [[signals]] cards of app.toml and its plugins. Do not edit.
export const SIGNALS = {
  attention: 'now',
  backup_active: 'nothing',
  backup_disabled: 'nothing',
  backup_failed: 'later',
  backup_stale: 'later',
  due_backlog: 'now',
  gemini_budget_80: 'now',
  gemini_budget_95: 'now',
  guard_shed: 'nothing',
  maintenance_mode: 'now',
  op_paused: 'nothing',
  processing_paused: 'nothing',
  second_copy_failed: 'later',
  second_copy_missing: 'later',
  second_copy_stale: 'later',
  status_unavailable: 'now',
} as const;
