/**
 * The VPS apps whose Home status Fleet provides: each app.toml entry with `[entries.status] provider = "fleet"` (its id
 * is its app's id). Home binds Fleet's VpsOps once per app with props `{ app }`; Fleet's own status leaves these apps'
 * workloads to them. Generated from the app.toml files: run python3 tools/service-catalog/catalog.py.
 */
// prettier-ignore
export const STATUS_APPS: readonly string[] = [
  // BEGIN service-catalog fleet-status-apps
  'codex-gateway',
  'newsletter',
  // END service-catalog fleet-status-apps
];
