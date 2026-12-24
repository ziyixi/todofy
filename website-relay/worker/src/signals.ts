// Written by tools/service-catalog/catalog.py from the [[signals]] cards of app.toml and its plugins. Do not edit.
export const SIGNALS = {
  status_unavailable: 'now',
  website_sync_blocked: 'later',
  website_sync_failed: 'later',
  website_sync_provider_unavailable: 'later',
  website_sync_stale: 'later',
  website_sync_unconfirmed: 'later',
  website_sync_unobserved: 'later',
} as const;
