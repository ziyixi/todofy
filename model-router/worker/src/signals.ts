// Written by tools/service-catalog/catalog.py from the [[signals]] cards of app.toml and its plugins. Do not edit.
export const SIGNALS = {
  anthropic_spend_80: 'later',
  api_spend_limit: 'now',
  backup_failed: 'later',
  backup_stale: 'later',
  budget_premise_broken: 'later',
  caller_spend_limit: 'now',
  machine_credential_short: 'later',
  maintenance_mode: 'now',
  model_execution_unknown: 'later',
  op_paused: 'nothing',
  provider_auth_failed: 'now',
  restore_drill_failed: 'later',
  restore_drill_stale: 'later',
  setting_refused: 'later',
  status_unavailable: 'now',
} as const;
