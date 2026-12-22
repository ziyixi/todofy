/**
 * The names of the public apps that run on the server (each app.toml with `[platform.vps]`), keyed by app id: Fleet
 * groups the workloads it finds under the app their `app.kubernetes.io/part-of` label names. Generated from each app's
 * app.toml (the name of its first entry): run python3 tools/service-catalog/catalog.py. A private app is shown by its id,
 * which only the report carries.
 */
// prettier-ignore
export const VPS_APPS: Readonly<Record<string, string>> = {
  // BEGIN service-catalog vps-apps
  'books-convert': '书架转换',
  'codex-gateway': 'Codex 推理',
  'kv-store': 'KV 存储',
  'newsletter': 'Newsletter 引擎',
  'platform': '平台运行时',
  // END service-catalog vps-apps
};
