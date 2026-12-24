// Written by tools/service-catalog/catalog.py from the [[signals]] cards of app.toml and its plugins. Do not edit.
export const SIGNALS = {
  archive_behind: 'later',
  archive_not_connected: 'later',
  device_stale: 'later',
  items_rejected: 'now',
  no_captures: 'now',
  no_device: 'nothing',
  op_paused: 'nothing',
  reads_over_budget: 'now',
  restore_drill_failed: 'later',
  restore_drill_stale: 'later',
  status_unavailable: 'now',
  storage_high: 'later',
  upload_over_budget: 'later',
} as const;
