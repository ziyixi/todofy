/**
 * The registry (docs/design-v2.md §3): what the dashboard shows, compiled into the Worker. Three
 * independent lists joined by id — entries (tiles), workers and resources (what Cloudflare measures),
 * flows (ordered stages across entries) — so one Worker can serve several flows and one flow can span
 * several Workers. The UI never imports this file: it receives the public view from GetRegistry
 * (`GET /api/v1/registry`), so no hostname enters the UI bundle.
 *
 * Only public DNS names of the owner's zone may appear here; no address, email, token or account
 * identifier (test/registry.test.ts enforces it). The one exception is a D1 database UUID or DO
 * namespace ID in a resource's `match` (format-checked, never served by GetRegistry, `GET /api/v1/registry`), which may be
 * filled in to name that row. Until then they stay `match: null` TODO placeholders: they match nothing,
 * and the account's row stays 未登记 with its raw ID.
 *
 * Adding a Worker (docs/design-v2.md §3.4): it appears in the Cloudflare table on its first request
 * without any change here; add a `workers` row (and an entry, if it is new) to name it, optionally a
 * flow stage and its resources, then run `npm test`.
 *
 * Adding an app's tile (docs/design-v2.md §3): one `entries` row in `apps`, its `workers` rows and its resources.
 * Its status source is `ops_v1` when the app has an Ops entrypoint the dashboard binds (a binding in env.ts and
 * wrangler.toml), else a `public_http` probe of a path its own Worker answers outside Access (`outside_access`,
 * `content_type`). An `ops_v1` status may add such a probe (`probe`) when only an anonymous request shows that the
 * app's host and route work, as for the links app. `.github/scripts/test_wrangler_configs.py` fails until every
 * production Worker and D1 database is registered here, and until every production Worker with a Custom Domain maps
 * to an `apps` or `sites` entry whose url is on one of its hosts (only `home` is exempt), so a newly deployed app
 * cannot stay off the dashboard.
 */
import {
  ACTIONS_CALLS_PER_TICK,
  CHANGES_CALLS_PER_TICK,
  DRIFT_CALLS_PER_TICK,
  LAYOUT_CALLS_PER_TICK,
  VIEW_BODY_BUDGET,
  VIEW_BODY_PER_SOURCE,
  VIEW_BUDGET_SOURCES,
  VIEW_ROWS_READ,
  type EntryGroup,
  type FlowGroup,
  type Registry,
  type RegistryEntry,
  type Stage,
  type TileMetricDef,
  type ViewId,
} from './api-types.ts';
import type {
  EntryDef,
  FlowDef,
  OperationDef,
  PublicProbe,
  RegistryDef,
  ResourceDef,
  WorkerDef,
} from './registry-types.ts';
import { OWNER_ZONE, RESOURCE_IDENTITIES } from './resource-identities.ts';

/**
 * A Durable Object namespace has no id before its Worker's first deploy: on a new account, bootstrap's `finalize`
 * records it in config/resources.toml (docs/rebuild.md step 6).
 */
const FIRST_DEPLOY_TODO = '首次发布后由 bootstrap finalize 记录 DO namespace 到 config/resources.toml';

/** Every registry host is this zone or one of its subdomains. */
export { OWNER_ZONE };

const ENTRY_GROUPS: readonly EntryGroup[] = [
  { id: 'apps', name: '应用', order: 1 },
  { id: 'sites', name: '站点', order: 2 },
  { id: 'services', name: '后台服务', order: 3 },
  { id: 'hidden', name: '平台', order: 9 },
];

const FLOW_GROUPS: readonly FlowGroup[] = [
  { id: 'mail', name: '邮件与任务', order: 1 },
  { id: 'content', name: '内容与发布', order: 2 },
];

// prettier-ignore
const ENTRIES: readonly EntryDef[] = [
  // BEGIN service-catalog entries
  {
    id: 'mail-hero',
    name: '邮件 › 收件',
    description: '固定地址收件、归档与 webhook 投递',
    group: 'apps',
    icon: 'mail',
    accent: 'blue',
    url: 'https://mail-hero.ziyixi.science/',
    access: true,
    status: { type: 'ops_v1', binding: 'MAIL_HERO', guard: true },
    tile_metric: { kind: 'counter', name: 'ingest_today_messages' },
    app_only_signals: ['backup_stale', 'backup_active', 'second_copy_failed', 'second_copy_stale', 'second_copy_missing', 'second_copy_retention_held'],
    order: 1,
  },
  {
    id: 'todofy',
    name: '邮件 › 摘要',
    description: '邮件摘要与每日报告',
    group: 'apps',
    icon: 'list-checks',
    accent: 'green',
    url: 'https://todofy.ziyixi.science/',
    access: true,
    status: { type: 'ops_v1', binding: 'TODOFY', guard: true },
    tile_metric: { kind: 'counter', name: 'received_24h' },
    app_only_signals: ['backup_stale', 'backup_failed', 'backup_disabled', 'backup_active', 'second_copy_failed', 'second_copy_stale'],
    order: 2,
  },
  {
    id: 'links',
    name: '短链接',
    description: 's.ziyixi.science 短链接与启动器',
    group: 'apps',
    icon: 'link',
    accent: 'slate',
    url: 'https://s.ziyixi.science/_/',
    access: true,
    status: {
      type: 'ops_v1',
      binding: 'LINKS',
      guard: false,
      probe: { url: 'https://s.ziyixi.science/robots.txt', expect: [200], content_type: 'text/plain', outside_access: true, error_rate: true },
    },
    tile_metric: { kind: 'latency' },
    app_only_signals: ['backup_stale', 'backup_failed', 'second_copy_failed', 'second_copy_stale', 'second_copy_missing'],
    order: 6,
  },
  {
    id: 'watch',
    name: '网页监视',
    description: '网页、订阅与接口的变化收件箱',
    group: 'apps',
    icon: 'eye',
    accent: 'blue',
    url: 'https://watch.ziyixi.science/',
    access: true,
    status: { type: 'ops_v1', binding: 'WATCH', guard: true },
    tile_metric: { kind: 'counter', name: 'changes_new' },
    app_only_signals: ['maintenance_mode', 'backup_stale', 'backup_failed', 'second_copy_failed', 'second_copy_stale', 'second_copy_missing', 'restore_drill_failed', 'restore_drill_stale'],
    order: 7,
  },
  {
    id: 'website',
    name: '个人网站',
    description: 'ziyixi.science，内容来自 Notion',
    group: 'sites',
    icon: 'globe',
    accent: 'violet',
    url: 'https://www.ziyixi.science/',
    access: false,
    status: {
      type: 'public_http',
      expect: [200],
      enabled: true,
      url: 'https://www.ziyixi.science/build-info.json',
    },
    tile_metric: { kind: 'latency' },
    app_only_signals: [],
    order: 1,
  },
  {
    id: 'notion-publish',
    name: '网站同步',
    description: '每日检查 Notion 内容并同步静态网站',
    group: 'services',
    icon: 'upload-cloud',
    accent: 'slate',
    url: null,
    access: false,
    status: { type: 'ops_v1', binding: 'NOTION_PUBLISH', guard: false },
    tile_metric: null,
    app_only_signals: [],
    order: 1,
  },
  {
    id: 'newsletter',
    name: 'Newsletter 引擎',
    description: '每日中文简报引擎：采编与投递；Notion 为异步备份',
    group: 'services',
    icon: 'newspaper',
    accent: 'amber',
    url: null,
    access: false,
    status: { type: 'ops_v1', provider: 'fleet', binding: 'NEWSLETTER', guard: false },
    tile_metric: null,
    app_only_signals: ['newsletter_config_current', 'newsletter_config_pending', 'newsletter_config_failed', 'newsletter_config_stale', 'newsletter_config_pinned', 'newsletter_config_unobserved'],
    order: 2,
  },
  {
    id: 'home',
    name: '个人控制台',
    description: '本页面：巡检、用量、金丝雀与摘要',
    group: 'hidden',
    icon: 'gauge',
    accent: 'slate',
    url: null,
    access: true,
    status: { type: 'self' },
    tile_metric: null,
    app_only_signals: [],
    order: 1,
  },
  {
    id: 'fleet',
    name: '服务器',
    description: 'k3s、系统 daemon 与后台服务状态',
    group: 'apps',
    icon: 'server',
    accent: 'slate',
    url: 'https://fleet.ziyixi.science/',
    access: true,
    status: { type: 'ops_v1', binding: 'FLEET', guard: false },
    tile_metric: null,
    app_only_signals: ['host_never_seen', 'host_stale', 'host_missing', 'daemon_k3s_inactive', 'daemon_k3s_failed', 'daemon_k3s_missing', 'daemon_k3s_unknown', 'daemon_k3s_activating', 'daemon_k3s_deactivating', 'daemon_cloudflared_inactive', 'daemon_cloudflared_failed', 'daemon_cloudflared_missing', 'daemon_cloudflared_unknown', 'daemon_cloudflared_activating', 'daemon_cloudflared_deactivating', 'daemon_ssh_inactive', 'daemon_ssh_failed', 'daemon_ssh_missing', 'daemon_ssh_unknown', 'daemon_ssh_activating', 'daemon_ssh_deactivating', 'daemon_cloudflared_platform_inactive', 'daemon_cloudflared_platform_failed', 'daemon_cloudflared_platform_missing', 'daemon_cloudflared_platform_unknown', 'daemon_cloudflared_platform_activating', 'daemon_cloudflared_platform_deactivating', 'cluster_degraded', 'cluster_unavailable', 'cluster_unknown', 'disk_high', 'memory_high', 'deployment_pending', 'release_held', 'release_failed', 'release_in_progress', 'runtime_drift', 'runtime_repair_manual', 'runtime_comparison_unavailable', 'ops_channel_invalid', 'host_component_outdated', 'workload_unready', 'workload_job_failed', 'workload_image_pull_failed', 'workload_inventory_incomplete'],
    order: 8,
  },
  {
    id: 'platform-runtime',
    name: '平台运行时',
    description: 'k3s 发布与运行状态 API；由 Fleet 展示状态',
    group: 'hidden',
    icon: 'server',
    accent: 'slate',
    url: null,
    access: false,
    status: { type: 'none', reason: 'via_fleet', note: '发布记录与运行状态由服务器监控上报' },
    tile_metric: null,
    app_only_signals: [],
    order: 3,
  },
  {
    id: 'mailsort',
    name: '邮件 › 分拣',
    description: 'Gmail 按阅读时效分级与归档',
    group: 'apps',
    icon: 'mail',
    accent: 'teal',
    url: 'https://sort.ziyixi.science/',
    access: true,
    status: { type: 'ops_v1', binding: 'MAILSORT', guard: false },
    tile_metric: { kind: 'counter', name: 'pending' },
    app_only_signals: ['backup_stale', 'backup_failed', 'second_copy_failed', 'second_copy_stale', 'second_copy_missing', 'restore_drill_failed', 'restore_drill_stale'],
    order: 9,
  },
  {
    id: 'recall',
    name: '浏览记录',
    description: '浏览时间线、读过内容的全文搜索与 Dropbox 归档',
    group: 'apps',
    icon: 'notebook-pen',
    accent: 'violet',
    url: 'https://recall.ziyixi.science/',
    access: true,
    status: { type: 'ops_v1', binding: 'RECALL', guard: false },
    tile_metric: null,
    app_only_signals: ['device_stale', 'restore_drill_failed', 'restore_drill_stale'],
    order: 10,
  },
  {
    id: 'tasks',
    name: '任务',
    description: '个人任务与规划',
    group: 'apps',
    icon: 'list-checks',
    accent: 'green',
    url: 'https://tasks.ziyixi.science/',
    access: true,
    status: { type: 'ops_v1', binding: 'TASKS', guard: false },
    tile_metric: null,
    app_only_signals: ['backup_stale', 'backup_failed', 'backup_verify_failed', 'second_copy_failed', 'second_copy_stale', 'second_copy_missing', 'mac_app_behind'],
    order: 30,
  },
  {
    id: 'personal-mcp',
    name: '个人 MCP',
    description: 'ChatGPT 私有工具与事件订阅',
    group: 'services',
    icon: 'server',
    accent: 'slate',
    url: null,
    access: true,
    status: { type: 'ops_v1', binding: 'PERSONAL_MCP', guard: true },
    tile_metric: { kind: 'counter', name: 'active_subscriptions' },
    app_only_signals: ['backup_stale', 'backup_failed', 'backup_verify_failed', 'maintenance_mode', 'second_copy_failed', 'second_copy_stale', 'second_copy_missing', 'restore_drill_failed', 'restore_drill_stale'],
    order: 4,
  },
  {
    id: 'codex-gateway',
    name: 'Codex 推理',
    description: 'VPS Codex 结构化推理服务',
    group: 'services',
    icon: 'server',
    accent: 'slate',
    url: null,
    access: false,
    status: { type: 'ops_v1', provider: 'fleet', binding: 'CODEX_GATEWAY', guard: false },
    tile_metric: null,
    app_only_signals: ['host_never_seen', 'host_stale', 'host_missing', 'codex_gateway_unavailable', 'codex_login_invalid', 'deployment_pending'],
    order: 5,
  },
  {
    id: 'model-router',
    name: '模型路由',
    description: '模型调用、请求记录与试运行',
    group: 'apps',
    icon: 'gauge',
    accent: 'green',
    url: 'https://models.ziyixi.science/',
    access: true,
    status: { type: 'ops_v1', binding: 'MODEL_ROUTER', guard: false },
    tile_metric: null,
    app_only_signals: ['model_execution_unknown', 'backup_stale', 'restore_drill_failed', 'restore_drill_stale', 'budget_premise_broken', 'provider_auth_failed', 'anthropic_spend_80', 'api_spend_limit', 'caller_spend_limit', 'machine_credential_short'],
    order: 31,
  },
  {
    id: 'newsletter-console',
    name: '每日简报',
    description: '期刊正文、运行、来源、模型调用与 Notion 备份',
    group: 'apps',
    icon: 'newspaper',
    accent: 'amber',
    url: 'https://news.ziyixi.science/',
    access: true,
    status: { type: 'ops_v1', binding: 'NEWSLETTER_CONSOLE', guard: false },
    tile_metric: null,
    app_only_signals: ['access_not_configured', 'ui_unavailable', 'upstream_not_configured'],
    order: 11,
  },
  {
    id: 'storage',
    name: '存储',
    description: '应用文件与 Dropbox 连接',
    group: 'apps',
    icon: 'database',
    accent: 'slate',
    url: 'https://storage.ziyixi.science/',
    access: true,
    status: { type: 'ops_v1', binding: 'STORAGE', guard: false },
    tile_metric: null,
    app_only_signals: ['maintenance_mode', 'backup_stale', 'backup_failed', 'provider_not_connected', 'provider_connection_invalid', 'provider_insufficient_space', 'provider_unavailable', 'provider_error', 'quota_warning', 'quota_exceeded', 'scan_stale', 'restore_drill_failed', 'restore_drill_stale', 'vps_backup_stale', 'vps_copy_stale', 'kv_backup_stale', 'kv_copy_stale', 'code_backup_stale', 'code_drill_stale', 'copy_retention_failed', 'machine_auth_refused'],
    order: 35,
  },
  {
    id: 'ui',
    name: '组件库',
    description: '统一的设计语言：令牌、组件和用法示例',
    group: 'apps',
    icon: 'notebook-pen',
    accent: 'teal',
    url: 'https://ui.ziyixi.science/',
    access: true,
    status: { type: 'ops_v1', binding: 'UI', guard: false },
    tile_metric: null,
    app_only_signals: ['access_not_configured'],
    order: 36,
  },
  {
    id: 'kv-store',
    name: 'KV 存储',
    description: 'VPS 共享 KV、Blob 与全文检索存储服务',
    group: 'hidden',
    icon: 'server',
    accent: 'slate',
    url: null,
    access: false,
    status: { type: 'none', reason: 'via_fleet', note: '运行状态与备份作业由服务器监控上报' },
    tile_metric: null,
    app_only_signals: [],
    order: 4,
  },
  // END service-catalog entries
  {
    // Not a monorepo app: the self-hosted VPS and home server keep their backups in the account's R2
    // (bucket vultr-backup). A resource needs an entry, so this hidden one exists only to name that
    // bucket's row; no tile, no Worker, nothing probed.
    id: 'self-hosted',
    name: '自托管服务器',
    description: 'VPS 与家中服务器；只登记其 R2 备份桶，无磁贴',
    group: 'hidden',
    icon: 'server',
    accent: 'slate',
    url: null,
    access: false,
    status: { type: 'none', reason: 'resource_only', note: '只登记 R2 备份桶，不是应用' },
    tile_metric: null,
    app_only_signals: [],
    order: 2,
  },
];

// prettier-ignore
const WORKERS: readonly WorkerDef[] = [
  // BEGIN service-catalog workers
  { script: 'mail-hero', entry: 'mail-hero', role: '收件、投递与 UI' },
  { script: 'todofy', entry: 'todofy', role: '网关与 UI' },
  { script: 'todofy-core', entry: 'todofy', role: '处理核心（TodofyCore）' },
  { script: 'home', entry: 'home', role: '本面板' },
  { script: 'links', entry: 'links', role: '短链接跳转与启动器' },
  { script: 'watch', entry: 'watch', role: '网页监视与 UI' },
  { script: 'ziyixi-notion-publish', entry: 'notion-publish', role: '发布 Worker' },
  { script: 'ziyixi-website', entry: 'website', role: '静态网站（仅静态资源）' },
  { script: 'fleet', entry: 'fleet', role: 'VPS 与后台服务监控' },
  { script: 'mailsort', entry: 'mailsort', role: 'Gmail 分拣与 UI' },
  { script: 'recall', entry: 'recall', role: '浏览记录、搜索与归档' },
  { script: 'tasks', entry: 'tasks', role: '任务存储与桌面规划' },
  { script: 'personal-mcp', entry: 'personal-mcp', role: '私有工具与事件订阅' },
  { script: 'model-router', entry: 'model-router', role: '统一模型推理与私有控制台' },
  { script: 'newsletter-console', entry: 'newsletter-console', role: '每日简报的只读控制台' },
  { script: 'storage', entry: 'storage', role: '共享文件存储' },
  { script: 'ui', entry: 'ui', role: '组件库' },
  // END service-catalog workers
];

const RESOURCES: readonly ResourceDef[] = [
  {
    id: 'model-router-db',
    kind: 'd1',
    name: 'Model Router 请求元数据',
    entry: 'model-router',
    match: RESOURCE_IDENTITIES['model-router-db'] ?? null,
  },
  {
    id: 'model-router-engine',
    kind: 'do',
    name: 'RouterEngine',
    entry: 'model-router',
    script: 'model-router',
    match: RESOURCE_IDENTITIES['model-router-engine'] ?? null,
    todo: '首次发布后记录 DO namespace 到 config/resources.toml',
  },
  {
    id: 'model-router-request-bodies',
    kind: 'r2',
    name: 'Model Router 七天请求内容',
    entry: 'model-router',
    match: 'model-router-request-bodies',
  },
  {
    id: 'model-router-backups',
    kind: 'r2',
    name: 'Model Router 每日备份',
    entry: 'model-router',
    match: 'model-router-backups',
  },
  { id: 'infra-state', kind: 'r2', name: '基础设施状态存储', entry: 'home', match: 'infra-state' },
  {
    id: 'fleet-state',
    kind: 'do',
    name: 'FleetState',
    entry: 'fleet',
    script: 'fleet',
    match: RESOURCE_IDENTITIES['fleet-state'] ?? null,
    todo: '首次 Fleet 发布后，记录 DO namespace 到 config/resources.toml',
  },
  {
    id: 'mailsort-state',
    kind: 'do',
    name: 'MailsortState',
    entry: 'mailsort',
    script: 'mailsort',
    match: RESOURCE_IDENTITIES['mailsort-state'] ?? null,
    todo: '首次 mailsort 发布后，记录 DO namespace 到 config/resources.toml',
  },
  {
    id: 'recall-state',
    kind: 'do',
    name: 'RecallState',
    entry: 'recall',
    script: 'recall',
    match: RESOURCE_IDENTITIES['recall-state'] ?? null,
    todo: '首次 recall 发布后，记录 DO namespace 到 config/resources.toml',
  },
  {
    id: 'storage-state',
    kind: 'do',
    name: 'StorageState',
    entry: 'storage',
    script: 'storage',
    match: RESOURCE_IDENTITIES['storage-state'] ?? null,
    todo: '首次 Storage 发布后记录 DO namespace',
  },
  {
    id: 'personal-mcp-subscriptions',
    kind: 'do',
    name: 'SubscriptionStore',
    entry: 'personal-mcp',
    script: 'personal-mcp',
    match: RESOURCE_IDENTITIES['personal-mcp-subscriptions'] ?? null,
    todo: FIRST_DEPLOY_TODO,
  },
  {
    id: 'mail-hero-db',
    kind: 'd1',
    name: 'mail-hero 主库',
    entry: 'mail-hero',
    match: RESOURCE_IDENTITIES['mail-hero-db'] ?? null,
  },
  {
    id: 'todofy-db',
    kind: 'd1',
    name: 'todofy 主库',
    entry: 'todofy',
    match: RESOURCE_IDENTITIES['todofy-db'] ?? null,
  },
  {
    id: 'mail-coordinator',
    kind: 'do',
    name: 'MailCoordinator',
    entry: 'mail-hero',
    script: 'mail-hero',
    match: RESOURCE_IDENTITIES['mail-coordinator'] ?? null,
    todo: FIRST_DEPLOY_TODO,
  },
  // Defined in todofy-core; the gateway `todofy` binds it by script_name.
  {
    id: 'todofy-core-do',
    kind: 'do',
    name: 'TodofyCore',
    entry: 'todofy',
    script: 'todofy-core',
    match: RESOURCE_IDENTITIES['todofy-core-do'] ?? null,
    todo: FIRST_DEPLOY_TODO,
  },
  {
    id: 'home-state',
    kind: 'do',
    name: 'HomeState',
    entry: 'home',
    script: 'home',
    match: RESOURCE_IDENTITIES['home-state'] ?? null,
    todo: FIRST_DEPLOY_TODO,
  },
  // Created for the links app's first deploy (L2, 2026-10-01).
  {
    id: 'links-db',
    kind: 'd1',
    name: 'links 短链接库',
    entry: 'links',
    match: RESOURCE_IDENTITIES['links-db'] ?? null,
  },
  // The links app's daily backup Alarm (links/wrangler.toml BACKUP_ALARM).
  {
    id: 'links-backup',
    kind: 'do',
    name: 'LinksBackup',
    entry: 'links',
    script: 'links',
    match: RESOURCE_IDENTITIES['links-backup'] ?? null,
    todo: FIRST_DEPLOY_TODO,
  },
  { id: 'tasks-db', kind: 'd1', name: 'Tasks 任务库', entry: 'tasks', match: RESOURCE_IDENTITIES['tasks-db'] ?? null },
  // Tasks' scheduled work (GTD counts, the Sunday review, the daily backup).
  {
    id: 'tasks-jobs',
    kind: 'do',
    name: 'TaskJobs',
    entry: 'tasks',
    script: 'tasks',
    match: RESOURCE_IDENTITIES['tasks-jobs'] ?? null,
    todo: FIRST_DEPLOY_TODO,
  },
  // Created by the watch app's first deploy (W2, 2026-10-02); id read from the account's Durable Object namespace list.
  {
    id: 'watch-state',
    kind: 'do',
    name: 'WatchState',
    entry: 'watch',
    script: 'watch',
    match: RESOURCE_IDENTITIES['watch-state'] ?? null,
    todo: FIRST_DEPLOY_TODO,
  },
  // IDs read from the account's D1, Durable Object namespace and R2 bucket lists (2026-09-30).
  { id: 'mail-hero-store', kind: 'r2', name: 'mail-hero 邮件存储', entry: 'mail-hero', match: 'mail-hero-store' },
  { id: 'mail-hero-backup', kind: 'r2', name: 'mail-hero 备份', entry: 'mail-hero', match: 'mail-hero-backups' },
  { id: 'todofy-backups', kind: 'r2', name: 'todofy 备份', entry: 'todofy', match: 'todofy-backups' },
  // recall's captured texts (recall/wrangler.toml STORE), created by "Infra apply" before recall's first deploy.
  { id: 'recall-store', kind: 'r2', name: 'recall 正文存储', entry: 'recall', match: 'recall-store' },
  // Tasks' own daily backups (tasks/wrangler.toml BACKUPS), created by "Infra apply" before Tasks bound it.
  { id: 'tasks-backups', kind: 'r2', name: 'Tasks 备份', entry: 'tasks', match: 'tasks-backups' },
  // Mailsort's own daily backups (mailsort/wrangler.toml BACKUPS), created by "Infra apply" before mailsort bound it.
  { id: 'mailsort-backups', kind: 'r2', name: 'mailsort 备份', entry: 'mailsort', match: 'mailsort-backups' },
  // The Personal MCP store's own daily backups (personal-mcp/wrangler.toml BACKUPS), created by "Infra apply" before it bound it.
  {
    id: 'personal-mcp-backups',
    kind: 'r2',
    name: 'Personal MCP 备份',
    entry: 'personal-mcp',
    match: 'personal-mcp-backups',
  },
  // The links app's own daily backups (links/wrangler.toml BACKUPS), created by "Infra apply" before links bound it.
  { id: 'links-backups', kind: 'r2', name: 'links 备份', entry: 'links', match: 'links-backups' },
  // Watch's private captured page text and screenshots (watch/wrangler.toml EVIDENCE_STORE).
  { id: 'watch-evidence', kind: 'r2', name: 'Watch 页面证据与截图', entry: 'watch', match: 'watch-evidence' },
  // Watch's own daily backups (watch/wrangler.toml BACKUPS), created by "Infra apply" before Watch bound it.
  { id: 'watch-backups', kind: 'r2', name: 'Watch 备份', entry: 'watch', match: 'watch-backups' },
  // Home's own daily backups (dashboard/wrangler.toml HOME_BACKUPS), created by "Infra apply" before Home bound it.
  { id: 'home-backups', kind: 'r2', name: 'Home 备份', entry: 'home', match: 'home-backups' },
  // StorageState's own daily backups (storage/wrangler.toml STORAGE_BACKUPS), created by "Infra apply" before Storage bound it.
  { id: 'storage-backups', kind: 'r2', name: 'Storage 备份', entry: 'storage', match: 'storage-backups' },
  // The self-hosted servers' backups (~790 MB on 2026-09-30), outside this repository.
  { id: 'vps-backup', kind: 'r2', name: 'VPS 备份', entry: 'self-hosted', match: 'vultr-backup' },
];

const FLOWS: readonly FlowDef[] = [
  {
    id: 'mail-to-task',
    name: '邮件 → 任务',
    group: 'mail',
    description: '来源邮箱转发的邮件经 Mail Hero 保存、解析、投递给 Todofy，生成摘要，出现在 Tasks 的 Mail 页。',
    order: 1,
    stages: [
      { id: 'forward', name: '来源转发', entry: null, signals: [], note: '来源邮箱的转发在面板之外' },
      {
        id: 'ingest',
        name: '收件与保存',
        entry: 'mail-hero',
        analytics: true,
        signals: [
          'maintenance_mode',
          'inbound_silent',
          'ingest_rejecting',
          'ingest_quota_80',
          'capacity_70',
          'capacity_85',
          'capacity_95',
        ],
        counters: ['ingest_today_messages', 'capacity_used_bytes'],
      },
      {
        id: 'parse',
        name: '解析',
        entry: 'mail-hero',
        signals: ['parse_failed', 'pending_stale'],
        counters: ['jobs_pending', 'oldest_pending_age_seconds'],
      },
      {
        id: 'deliver',
        name: 'Webhook 投递',
        entry: 'mail-hero',
        signals: [
          'endpoint_blocked',
          'endpoint_paused',
          'delivery_failed',
          'policy_error',
          'force_send_paused',
          'send_paused',
          'forwarding_off',
        ],
        hold_signals: ['endpoint_paused', 'force_send_paused', 'send_paused', 'forwarding_off'],
        counters: ['delivery_failed', 'blocked_waiting'],
      },
      {
        id: 'consume',
        name: 'Todofy 摘要',
        entry: 'todofy',
        workers: ['todofy', 'todofy-core'],
        analytics: true,
        signals: ['maintenance_mode', 'processing_paused', 'gemini_budget_80', 'gemini_budget_95', 'due_backlog'],
        hold_signals: ['processing_paused'],
        counters: ['received_24h', 'gemini_calls', 'active_events'],
      },
      {
        id: 'tasks',
        name: '待处理邮件',
        entry: 'todofy',
        workers: ['todofy-core'],
        signals: ['attention'],
        counters: ['attention_events'],
        note: '在 Tasks 的 Mail 页转成任务',
      },
    ],
    canary: {
      id: 'mail-todofy',
      runner: 'mail_todofy_v1',
      stage_map: { delivery: 'deliver', consumer: 'consume' },
      fresh_hours: 30,
      scope_note: '由 Mail Hero 直接创建合成邮件，验证投递与 Todofy 处理；不经过来源转发、收件和解析，也不创建任务。',
    },
  },
  {
    // docs: tasks/docs/design.md (GTD). The GTD loop: mail arrives and waits in Todofy (收集), Tasks
    // counts its Inbox, overdue work and completions once a day, and its Sunday review task closes the
    // week. 理清 and 组织 stay manual in Tasks.
    id: 'gtd',
    name: 'GTD 循环',
    group: 'mail',
    description:
      '邮件在 Tasks 的 Mail 页转成任务后，Tasks 每日计数、每周日生成回顾任务；理清与组织在 Tasks 中手动完成。',
    order: 2,
    stages: [
      {
        id: 'capture',
        name: '收集',
        entry: 'todofy',
        workers: ['todofy-core'],
        signals: [],
        counters: ['received_24h', 'carryover_open'],
      },
      {
        id: 'clarify',
        name: '理清',
        entry: 'tasks',
        workers: ['tasks'],
        signals: [],
        counters: ['inbox_open', 'inbox_oldest_days'],
        note: '标题仍是邮件主题；理清靠人工',
      },
      {
        id: 'organize',
        name: '组织',
        entry: 'tasks',
        workers: ['tasks'],
        signals: [],
        counters: ['overdue'],
        note: '在 Tasks 中手动整理',
      },
      {
        id: 'reflect',
        name: '回顾',
        entry: 'tasks',
        workers: ['tasks'],
        signals: ['review_overdue', 'gtd_stale'],
        counters: ['review_age_days', 'completed_7d'],
      },
      { id: 'engage', name: '执行', entry: null, signals: [], note: '在 Tasks 中完成，面板之外' },
    ],
    canary: null,
  },
  {
    id: 'site-publish',
    name: '网站发布',
    group: 'content',
    description: 'Notion 内容经发布 Worker 上线到个人网站。',
    order: 1,
    stages: [
      { id: 'source', name: 'Notion', entry: null, signals: [], note: '内容源在面板之外' },
      {
        id: 'publish',
        name: '内容同步',
        entry: 'notion-publish',
        signals: [
          'website_sync_stale',
          'website_sync_failed',
          'website_sync_blocked',
          'website_sync_unconfirmed',
          'website_sync_provider_unavailable',
        ],
      },
      { id: 'serve', name: '网站可用', entry: 'website', signals: [] },
    ],
    canary: null,
  },
  {
    // Newsletter's own SQLite record is the authority (its runs, issues and deliveries are read in the Newsletter
    // console); Notion keeps an asynchronous backup copy, so it is no stage of this flow. Stage ids stay stable for
    // reminders already targeted at them.
    id: 'daily-newsletter',
    name: '每日 Newsletter',
    group: 'content',
    description:
      '每日 07:00（洛杉矶）采编并投递，可选读取 Todofy 个人事项；Notion 是异步备份，详情见 Newsletter 控制台。',
    order: 2,
    stages: [
      { id: 'report', name: 'Todofy 个人事项', entry: 'todofy', workers: ['todofy'], signals: [] },
      {
        id: 'fetch',
        name: '采编与投递',
        entry: 'newsletter',
        signals: [
          'host_never_seen',
          'host_stale',
          'host_missing',
          'newsletter_unavailable',
          'newsletter_side_effect_unknown',
          'newsletter_unknown',
          'newsletter_delivery_rejected',
          'newsletter_delivery_overdue',
          'newsletter_delivery_accepted',
          'newsletter_paused',
          'deployment_pending',
        ],
        hold_signals: ['newsletter_paused'],
        counters: ['queued_count', 'inflight_count', 'unknown_count'],
        note: '监督进程与发布排空，不证明采编或模型成功',
      },
    ],
    canary: null,
  },
  {
    id: 'web-watch',
    name: '网页监视',
    group: 'content',
    description: '网页、订阅与接口按计划检查，确认的变化进收件箱，每日摘要与紧急变化在 Tasks 创建任务。',
    order: 3,
    stages: [
      { id: 'source', name: '网站', entry: null, signals: [], note: '被监视的网站在面板之外' },
      {
        id: 'check',
        name: '检查',
        entry: 'watch',
        signals: ['scheduler_stale', 'watches_broken'],
        counters: ['fetches_today', 'watches_failing'],
      },
      { id: 'inbox', name: '变化收件箱', entry: 'watch', signals: [], counters: ['changes_new'] },
      {
        id: 'send',
        name: '交给 Tasks',
        entry: 'watch',
        signals: ['notify_unsettled'],
        counters: ['intents_sent_today'],
      },
    ],
    canary: null,
  },
];

/**
 * The operations the apps declare (app.toml `[[operations]]`, docs/service-catalog.md "Operations"), in entry order.
 * Home answers an operation that is not here as not offered (op-catalog-client.ts).
 */
// prettier-ignore
const OPERATIONS: readonly OperationDef[] = [
  // BEGIN service-catalog operations
  {
    entry: 'mail-hero',
    id: 'shed',
    title: '延后后台任务',
    description: '到期前延后原件对账、保留期清理和金丝雀清理（各自距上次完整执行最长 48 小时）；收件、解析、投递及其重试照常，到期自动恢复。',
    method: 'set_guard',
    tier: 'T1',
    undo: 'expires',
    until_max_hours: 36,
    target: null,
    per_utc_day: null,
    via: null,
    cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
    expected_signals: [{ source: 'mail-hero', code: 'guard_shed' }, { source: 'dashboard', code: 'guard_shed' }],
  },
  {
    entry: 'mail-hero',
    id: 'backup_now',
    title: '立即备份',
    description: '立即做一次原生快照，只保留最新一份、不占定时轮转；期间最长 30 分钟暂停解析、投递、清理和管理写入，收件照常。每个 UTC 日最多一次，20 小时内已有完整备份时拒绝。',
    method: 'run_op',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: 1,
    via: null,
    cost: { source_requests: 0, storage_requests: null, model_microusd: 0 },
    expected_signals: [{ source: 'mail-hero', code: 'backup_active' }],
  },
  {
    entry: 'mail-hero',
    id: 'retry_failed_deliveries',
    title: '重试失败投递',
    description: '把当前目标上可重试的失败投递按原事件 ID、冻结请求和目标版本各重发一次：限 30 天内、尚无送达或在途事件的邮件，每次最多 20 封；结构性、认证和策略错误不重试；遇 404/405/3xx 如 owner 重试立即阻断目标 6 小时。每个 UTC 日最多 4 次；发送或目标暂停、目标阻断、备份中或无可重试时拒绝。',
    method: 'run_op',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: 4,
    via: null,
    cost: { source_requests: 0, storage_requests: null, model_microusd: 0 },
    expected_signals: [{ source: 'mail-hero', code: 'pending_stale' }],
  },
  {
    entry: 'mail-hero',
    id: 'pause_sending',
    title: '暂停投递',
    description: '到期前暂停向消费者投递（同部署变量 FORCE_SEND_PAUSED），收件、解析和归档照常；必须带到期时间，最长 24 小时，到期自动恢复，到期时间不晚于现在即提前结束。只叠加在部署变量和 owner 的暂停之上，不解除它们；维护模式时拒绝。',
    method: 'run_op',
    tier: 'T2',
    undo: 'expires',
    until_max_hours: 24,
    target: null,
    per_utc_day: null,
    via: null,
    cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
    expected_signals: [{ source: 'mail-hero', code: 'op_paused' }, { source: 'mail-hero', code: 'pending_stale' }],
  },
  {
    entry: 'todofy',
    id: 'shed',
    title: '延后后台任务',
    description: '到期前延后每日备份（最长到上次完整备份满 36 小时）、保留期清理和指标汇总（最长到上次完整执行满 72 小时）；收件、真实邮件处理和金丝雀照常，到期自动恢复。',
    method: 'set_guard',
    tier: 'T1',
    undo: 'expires',
    until_max_hours: 36,
    target: null,
    per_utc_day: null,
    via: null,
    cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
    expected_signals: [{ source: 'todofy', code: 'guard_shed' }, { source: 'dashboard', code: 'guard_shed' }],
  },
  {
    entry: 'todofy',
    id: 'retry_stuck_events',
    title: '重试卡住的事件',
    description: '把已停止自动重试的模型失败邮件（最久未重试的至多 10 封）各重试一次摘要，只在没有待处理邮件时进行，失败的放回原处，不暂停任何功能；模型花费按 Model Router 估算到 0.2 美元即停，当天 Gemini 预算用到一半即停、其余留给新邮件。每个 UTC 日最多 3 次，维护、暂停处理或无可重试邮件时拒绝。',
    method: 'run_op',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: 3,
    via: null,
    cost: { source_requests: 0, storage_requests: null, model_microusd: 200000 },
    expected_signals: [],
  },
  {
    entry: 'todofy',
    id: 'pause_processing',
    title: '暂停处理',
    description: '到期前暂停摘要处理（同部署变量 PROCESSING_PAUSED），收件和保存照常，邮件等待；必须带到期时间，最长 24 小时，到期自动恢复，到期时间不晚于现在即提前结束。只叠加在部署变量之上，不解除它；维护模式时拒绝。',
    method: 'run_op',
    tier: 'T2',
    undo: 'expires',
    until_max_hours: 24,
    target: null,
    per_utc_day: null,
    via: null,
    cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
    expected_signals: [{ source: 'todofy', code: 'op_paused' }, { source: 'todofy', code: 'due_backlog' }, { source: 'todofy', code: 'attention' }],
  },
  {
    entry: 'links',
    id: 'backup_now',
    title: '立即备份',
    description: '立即把短链接数据库完整备份一次，只另外保留最新一份、不占每日 30 份轮转，也不改动每日计划；期间跳转和编辑照常，不暂停任何功能。每个 UTC 日最多一次，备份进行中或 20 小时内已有完整备份时拒绝。',
    method: 'run_op',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: 1,
    via: null,
    cost: { source_requests: 0, storage_requests: null, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'watch',
    id: 'shed',
    title: '延后后台任务',
    description: '到期前延后定时检查（每个监视最长到上次检查满一天）和每日清扫（直到到期）；手动检查、待确认变化、通知 Tasks 和管理操作照常，到期自动恢复。',
    method: 'set_guard',
    tier: 'T1',
    undo: 'expires',
    until_max_hours: 36,
    target: null,
    per_utc_day: null,
    via: null,
    cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
    expected_signals: [{ source: 'watch', code: 'guard_shed' }, { source: 'dashboard', code: 'guard_shed' }],
  },
  {
    entry: 'watch',
    id: 'backup_now',
    title: '立即备份',
    description: '立即把网页监视的全部表和证据备份到 R2，只保留最新一份手动备份、不占定时轮转；复制期间（通常几秒）定时检查、通知 Tasks 和清扫暂停，写入被拒绝、需重试。每个 UTC 日最多一次，20 小时内已有完整备份、正在备份、定时备份已到期或尚无数据时拒绝。',
    method: 'run_op',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: 1,
    via: null,
    cost: { source_requests: 0, storage_requests: null, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'watch',
    id: 'pause_checks',
    title: '暂停全部检查',
    description: '到期前暂停所有定时检查和待确认变化的复查，owner 的立即检查、通知 Tasks、清扫和备份照常；不改任何监视，到期或提前结束后只恢复本操作暂停的检查，owner 暂停的保持暂停。必须带到期时间，最长 24 小时，到期时间不晚于现在即提前结束。',
    method: 'run_op',
    tier: 'T2',
    undo: 'expires',
    until_max_hours: 24,
    target: null,
    per_utc_day: null,
    via: null,
    cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
    expected_signals: [{ source: 'watch', code: 'op_paused' }],
  },
  {
    entry: 'newsletter',
    id: 'newsletter_notion_reconcile',
    title: '回读核对 Notion',
    description: '让引擎立即回读结果未知的 Notion 创建和追加：读到已落地的补记确认，其余保持待核对。不写 Notion，不碰投递、packet 和 workflow attempt；不带参数，结论由引擎按同步键得出。调用期间（至多 150 秒）后台 Notion 同步和部署排空等它结束。',
    method: 'platform_op',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: null,
    via: null,
    cost: { source_requests: 322, storage_requests: null, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'newsletter',
    id: 'newsletter_notion_retry',
    title: '强制重试 Notion 写入',
    description: '同样回读；读到未落地、且已待核对至少 30 分钟的写入立即交还后台同步重写，不等自动重试。不碰投递、packet 和 workflow attempt；不带参数。调用期间（至多 150 秒）后台 Notion 同步和部署排空等它结束。',
    method: 'platform_op',
    tier: 'T2',
    undo: 'manual',
    until_max_hours: null,
    target: null,
    per_utc_day: null,
    via: null,
    cost: { source_requests: 322, storage_requests: null, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'home',
    id: 'refresh',
    title: '刷新',
    description: '立即重读各应用的状态和公开探测（每个应用十分钟内最多读一次，整体每分钟最多一次），再重算提醒和事项；不改动任何应用。',
    method: 'home',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: null,
    via: null,
    cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'home',
    id: 'canary_run',
    title: '运行金丝雀',
    description: '立即发起一次邮件到任务的端到端金丝雀：Mail Hero 合成测试邮件，Todofy 用模型概括后结束、不建任务。与 owner 的手动次数分开计，每个 UTC 日最多 3 次，同时只跑一个。',
    method: 'home',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: 3,
    via: null,
    cost: { source_requests: 0, storage_requests: null, model_microusd: 100000 },
    expected_signals: [],
  },
  {
    entry: 'home',
    id: 'website_sync',
    title: '网站同步',
    description: '请网站中转立即检查一次 Notion，有改动时发布网站；同一请求只发一次，结果未确认时只查询、不重发。',
    method: 'home',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: null,
    via: null,
    cost: { source_requests: null, storage_requests: null, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'home',
    id: 'switch_quota_plan',
    title: '切换套餐口径',
    description: '把 Home 判断用量的额度表切到另一种：Workers Free 每日额度，或 Workers Paid 月度含量，守护和事项随之重算；只能由 owner 在 Home 上发起。',
    method: 'home',
    tier: 'T2',
    undo: 'manual',
    until_max_hours: null,
    target: null,
    per_utc_day: null,
    via: ['owner_home'],
    cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'home',
    id: 'usage_window',
    title: '登记用量窗口',
    description: '登记一段预期的高用量，最晚到 72 小时后结束：一般从现在起，由某行的用量异常事项发起时从异常那天的 UTC 零点起（解释那一天）；由事项发起时只针对该事项的额度行，否则针对全部额度行。期间这些额度的用量异常不生成事项，耗尽预测照常；不记预计增量，不启停任何工作。',
    method: 'home',
    tier: 'T1',
    undo: 'expires',
    until_max_hours: 72,
    target: null,
    per_utc_day: null,
    via: null,
    cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'home',
    id: 'backup_verify',
    title: '校验备份',
    description: '在 Home 自己的 Worker 里读回最新一份完整备份，按清单逐个分片核对大小、SHA-256 和行数（最多 10,000 个分片），不建不删任何对象，内容不离开 Home；未通过时 Home 自己提醒，直到之后一次校验通过。备份、恢复或校验进行中拒绝，每个 UTC 日最多一次。',
    method: 'home',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: 1,
    via: null,
    cost: { source_requests: 0, storage_requests: null, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'mailsort',
    id: 'backup_now',
    title: '立即备份',
    description: '立即把邮件分拣的全部表备份到 R2，只保留最新一份手动备份、不占定时轮转；复制期间（通常一分钟内，最长 30 分钟）分级流水线暂停，不读写 Gmail、不调模型，owner 的修改照常。每个 UTC 日最多一次，20 小时内已有完整备份、正在备份、定时备份已到期或尚无数据时拒绝。',
    method: 'run_op',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: 1,
    via: null,
    cost: { source_requests: 0, storage_requests: null, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'mailsort',
    id: 'mode_off',
    title: '关闭分拣',
    description: '把 owner 的模式设为关闭，与在设置里改模式相同：分级流水线停止，不读写 Gmail、不调模型，owner 的修改和备份照常。不会自动恢复，由 owner 在设置里改回或用「切到正式模式」撤销。',
    method: 'run_op',
    tier: 'T2',
    undo: 'manual',
    until_max_hours: null,
    target: null,
    per_utc_day: null,
    via: null,
    cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'mailsort',
    id: 'mode_live',
    title: '切到正式模式',
    description: '把 owner 的模式设为正式，与在设置里改模式相同：流水线在自身写入上限内把标签写到 Gmail（外部系统）并调用模型。永不超过部署上限 MAILSORT_MODE，上限低于正式时拒绝。不会自动恢复，由 owner 改回或用「关闭分拣」撤销。只能由 owner 在 Home 上发起。',
    method: 'run_op',
    tier: 'T2',
    undo: 'manual',
    until_max_hours: null,
    target: null,
    per_utc_day: null,
    via: ['owner_home'],
    cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'recall',
    id: 'archive_sync_now',
    title: '立即同步归档',
    description: '立即开始一次归档同步，把尚未写入 Dropbox 的变更分批写完；跳过自身的失败退避，但遵守 Dropbox 要求的等待。采集、搜索和编辑照常，上传在每批写入期间排队，不删除或移动 Dropbox 文件。每个 UTC 日最多一次；未连接、已在补写积压或没有待写变更时拒绝。',
    method: 'run_op',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: 1,
    via: null,
    cost: { source_requests: 0, storage_requests: null, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'recall',
    id: 'pause_capture',
    title: '暂停采集',
    description: '到期前不再记录扩展上传的浏览和正文：上传照常应答并被丢弃，期间采集的内容永久丢失、之后无法补回；搜索、编辑和归档照常。必须带到期时间，最长 12 小时，到期自动恢复，到期时间不晚于现在即提前结束。',
    method: 'run_op',
    tier: 'T2',
    undo: 'expires',
    until_max_hours: 12,
    target: null,
    per_utc_day: null,
    via: null,
    cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
    expected_signals: [{ source: 'recall', code: 'op_paused' }, { source: 'recall', code: 'device_stale' }],
  },
  {
    entry: 'tasks',
    id: 'backup_now',
    title: '立即备份',
    description: '立即把 D1 的全部表备份到私有桶，作为唯一一份手动备份另存，不占每日轮转、不改定时计划；约一分钟，期间不暂停任何功能，同时进行的编辑可能不在其中。每个 UTC 日最多一次，20 小时内已有完整备份时拒绝。',
    method: 'run_op',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: 1,
    via: null,
    cost: { source_requests: 0, storage_requests: null, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'tasks',
    id: 'backup_verify',
    title: '校验备份',
    description: '在 Tasks 自己的 Worker 里读回最新一份完整备份，按清单逐个分片核对大小、SHA-256 和行数（最多 10,000 个分片），不建不删任何对象，内容不离开 Tasks；结果计入下一次状态。备份或校验进行中拒绝，每个 UTC 日最多一次。',
    method: 'run_op',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: 1,
    via: null,
    cost: { source_requests: 0, storage_requests: null, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'personal-mcp',
    id: 'shed',
    title: '延后后台任务',
    description: '到期前把事件来源（任务、邮件、Home 提醒）和 Work 的 Watch 动态的后台检查从每分钟放宽到每 15 分钟，变化不丢、稍后送达；工具调用、订阅、回调投递及其重试、备份照常，到期自动恢复。',
    method: 'set_guard',
    tier: 'T1',
    undo: 'expires',
    until_max_hours: 36,
    target: null,
    per_utc_day: null,
    via: null,
    cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
    expected_signals: [{ source: 'personal-mcp', code: 'guard_shed' }, { source: 'dashboard', code: 'guard_shed' }],
  },
  {
    entry: 'personal-mcp',
    id: 'backup_now',
    title: '立即备份',
    description: '立即把个人 MCP 的工作记录、订阅和投递完整备份到 R2，只保留最新一份手动备份、不占定时轮转；备份期间工具调用、订阅和事件投递照常，到点的定时备份等它结束再开始。每个 UTC 日最多一次，20 小时内已有完整备份或尚无数据时拒绝。',
    method: 'run_op',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: 1,
    via: null,
    cost: { source_requests: 0, storage_requests: null, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'personal-mcp',
    id: 'backup_verify',
    title: '校验备份',
    description: '在个人 MCP 自己的 Worker 里读回最新一份完整备份，按清单逐个分片核对大小、SHA-256 和行数（最多 10,000 个分片），不建不删任何对象，内容不离开个人 MCP；结果计入下一次状态。备份或校验进行中拒绝，每个 UTC 日最多一次。',
    method: 'run_op',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: 1,
    via: null,
    cost: { source_requests: 0, storage_requests: null, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'model-router',
    id: 'backup_now',
    title: '立即备份',
    description: '立即把请求记录和保留期内的输入/输出另存一份手动备份，只保留最新一份、不占每日副本，也不改动每日计划，到期的每日备份等它结束后继续；期间调用照常。维护模式、每个 UTC 日已有一次、备份进行中或 20 小时内已有完整备份时拒绝。',
    method: 'run_op',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: 1,
    via: null,
    cost: { source_requests: 0, storage_requests: null, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'model-router',
    id: 'pause_background_callers',
    title: '暂停后台调用方',
    description: '到期前拒绝非交互调用方（应用绑定、Newsletter 与私有应用）的新推理，答可重试的暂时不可用；owner 控制台、进行中的调用和关闭会话照常。必须带到期时间，最长 24 小时，到期自动恢复，到期时间不晚于现在即提前结束；维护模式时拒绝。',
    method: 'run_op',
    tier: 'T2',
    undo: 'expires',
    until_max_hours: 24,
    target: null,
    per_utc_day: null,
    via: null,
    cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
    expected_signals: [{ source: 'model-router', code: 'op_paused' }],
  },
  {
    entry: 'storage',
    id: 'scan_sizes',
    title: '扫描空间占用',
    description: '从 Alarm 只读扫描 Dropbox 中的对象，重算各命名空间的字节总数和配额用量；每个 UTC 日最多一次，已有扫描在进行时并入它。',
    method: 'run_op',
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: 1,
    via: null,
    cost: { source_requests: 0, storage_requests: null, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'storage',
    id: 'cleanup_by_manifest',
    title: '按删除清单清理',
    description: '按所属应用发布的删除清单，把根指针和条目都未变化的对象移入该命名空间的回收区，14 天后才永久删除；需 owner 已为该命名空间打开清理，只能由 owner 在 Home 上发起。',
    method: 'run_op',
    tier: 'T2',
    undo: 'manual',
    until_max_hours: null,
    target: 'manifest',
    per_utc_day: null,
    via: ['owner_home'],
    cost: { source_requests: 0, storage_requests: null, model_microusd: 0 },
    expected_signals: [],
  },
  {
    entry: 'storage',
    id: 'restore_trash',
    title: '从回收区恢复',
    description: '把仍在回收区的一批清理对象移回原位置，已永久删除的条目不会回来，该批之后不再永久删除；只能由 owner 在 Home 上发起。',
    method: 'run_op',
    tier: 'T2',
    undo: 'manual',
    until_max_hours: null,
    target: 'manifest',
    per_utc_day: null,
    via: ['owner_home'],
    cost: { source_requests: 0, storage_requests: null, model_microusd: 0 },
    expected_signals: [],
  },
  // END service-catalog operations
];

export const REGISTRY: RegistryDef = {
  entry_groups: ENTRY_GROUPS,
  flow_groups: FLOW_GROUPS,
  entries: ENTRIES,
  workers: WORKERS,
  resources: RESOURCES,
  flows: FLOWS,
  operations: OPERATIONS,
};

/**
 * Signals every ops_v1 entry may emit that belong to the platform rather than a stage: reachability
 * (`status_unavailable`), the guard (`guard_shed`) and an operation's timed pause (`op_paused`, contracts/ops-v1
 * IMPLEMENTATION.md §1), shown on the app's card and its page.
 */
export const PLATFORM_SIGNALS: readonly string[] = ['status_unavailable', 'guard_shed', 'op_paused'];

// ---- lookups ----------------------------------------------------------------------------------------

export function entryById(id: string, registry: RegistryDef = REGISTRY): EntryDef | undefined {
  return registry.entries.find((entry) => entry.id === id);
}

/** The operation `id` the registry declares for `entry`, or undefined (not offered). */
export function operationOf(entry: string, id: string, registry: RegistryDef = REGISTRY): OperationDef | undefined {
  return registry.operations.find((operation) => operation.entry === entry && operation.id === id);
}

/** Script name → entry id, for the Worker table and the quota breakdowns; unknown → undefined (未登记). */
export function entryOfScript(script: string, registry: RegistryDef = REGISTRY): string | undefined {
  return registry.workers.find((worker) => worker.script === script)?.entry;
}

/** The scripts a stage runs on: its `workers`, or all of its entry's workers. */
export function stageScripts(stage: FlowDef['stages'][number], registry: RegistryDef = REGISTRY): readonly string[] {
  if (stage.entry === null) return [];
  return (
    stage.workers ?? registry.workers.filter((worker) => worker.entry === stage.entry).map((worker) => worker.script)
  );
}

/** Flow ids a script takes part in (the Worker table's flow tags), by group order then flow order. */
export function flowsOfScript(script: string, registry: RegistryDef = REGISTRY): string[] {
  const groupOrder = (flow: FlowDef): number =>
    registry.flow_groups.find((group) => group.id === flow.group)?.order ?? 99;
  return [...registry.flows]
    .sort((a, b) => groupOrder(a) - groupOrder(b) || a.order - b.order)
    .filter((flow) => flow.stages.some((stage) => stageScripts(stage, registry).includes(script)))
    .map((flow) => flow.id);
}

/** The probe an entry runs each tick: its enabled `public_http` status, or its `ops_v1` status's `probe`; else null. */
export function entryProbe(entry: EntryDef): PublicProbe | null {
  const status = entry.status;
  if (status.type === 'public_http') return status.enabled ? status : null;
  return status.type === 'ops_v1' ? (status.probe ?? null) : null;
}

/** A GraphQL identifier (databaseId, namespaceId, bucketName) → its registry resource, if mapped. */
export function resourceByMatch(
  kind: ResourceDef['kind'],
  id: string,
  registry: RegistryDef = REGISTRY,
): ResourceDef | undefined {
  return registry.resources.find(
    (resource) => resource.kind === kind && resource.match !== null && resource.match === id,
  );
}

/**
 * Durable Object namespace ID -> defining Worker script name (`resource.script`, or its entry's primary script).
 * Used to exclude cross-Worker `WorkerEntrypoint` RPC calls that Cloudflare attributes to the caller's DO namespace.
 */
export function ownedDoNamespaces(registry: RegistryDef = REGISTRY): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const resource of registry.resources) {
    if (resource.kind !== 'do' || resource.match === null) continue;
    const owner = resource.script ?? registry.workers.find((worker) => worker.entry === resource.entry)?.script;
    if (owner !== undefined) map.set(resource.match, owner);
  }
  return map;
}

/**
 * Outbound calls of one tick computed from the registry (design-v2.md §5): status() per ops_v1 entry (and the
 * website relay's getSyncStatus with notion-publish's), one GET per probe (entryProbe), the GraphQL query,
 * setGuard per guarded entry, two canary calls per canary, the drift check's read-only calls (at most
 * DRIFT_CALLS_PER_TICK), the GitHub Actions read (at most ACTIONS_CALLS_PER_TICK), the CI and infrastructure merges'
 * read (at most CHANGES_CALLS_PER_TICK), the repository layout's read (at most LAYOUT_CALLS_PER_TICK).
 */
export function outboundPerTick(registry: RegistryDef = REGISTRY): number {
  const ops = registry.entries.filter((entry) => entry.status.type === 'ops_v1');
  const guarded = ops.filter((entry) => entry.status.type === 'ops_v1' && entry.status.guard);
  const canaries = registry.flows.filter((flow) => flow.canary !== null).length;
  return (
    statusCalls(registry) +
    probeCount(registry) +
    1 +
    guarded.length +
    2 * canaries +
    DRIFT_CALLS_PER_TICK +
    ACTIONS_CALLS_PER_TICK +
    CHANGES_CALLS_PER_TICK +
    LAYOUT_CALLS_PER_TICK
  );
}

/** Outbound calls of one owner refresh: status() and probes of /home, or GraphQL and a drift batch of /cloudflare. */
export function outboundPerRefresh(registry: RegistryDef = REGISTRY): number {
  return Math.max(statusCalls(registry) + probeCount(registry), 1 + DRIFT_CALLS_PER_TICK);
}

/**
 * Calls of one tick into other Workers through service bindings, within MAX_WORKER_CALLS: status() per ops_v1 entry (and
 * the relay's getSyncStatus), setGuard per guarded entry, the canary's two. Probes, GraphQL, drift and GitHub are fetches.
 */
export function workerCallsPerTick(registry: RegistryDef = REGISTRY): number {
  const guarded = registry.entries.filter((entry) => entry.status.type === 'ops_v1' && entry.status.guard).length;
  const canaries = registry.flows.filter((flow) => flow.canary !== null).length;
  return statusCalls(registry) + guarded + 2 * canaries;
}

/** Calls of one owner refresh into other Workers: the status reads. */
export function workerCallsPerRefresh(registry: RegistryDef = REGISTRY): number {
  return statusCalls(registry);
}

/** The sources a view reads per build: a status per ops_v1 entry and a probe document per probed entry. */
export function viewSources(registry: RegistryDef = REGISTRY): number {
  return registry.entries.filter((entry) => entry.status.type === 'ops_v1').length + probeCount(registry);
}

/** A view's body budget for `registry`: VIEW_BODY_BUDGET, plus VIEW_BODY_PER_SOURCE per source beyond VIEW_BUDGET_SOURCES. */
export function viewBodyBudget(view: keyof typeof VIEW_BODY_BUDGET, registry: RegistryDef = REGISTRY): number {
  return VIEW_BODY_BUDGET[view] + VIEW_BODY_PER_SOURCE[view] * Math.max(0, viewSources(registry) - VIEW_BUDGET_SOURCES);
}

/** The rows a view may read for `registry`: VIEW_ROWS_READ, plus one per source beyond VIEW_BUDGET_SOURCES. */
export function viewRowsRead(view: ViewId, registry: RegistryDef = REGISTRY): number {
  return VIEW_ROWS_READ[view] + Math.max(0, viewSources(registry) - VIEW_BUDGET_SOURCES);
}

/** status() per ops_v1 entry, plus the relay's sync evidence read with notion-publish's (website-sync.ts). */
function statusCalls(registry: RegistryDef): number {
  const ops = registry.entries.filter((entry) => entry.status.type === 'ops_v1');
  return ops.length + (ops.some((entry) => entry.id === 'notion-publish') ? 1 : 0);
}

function probeCount(registry: RegistryDef): number {
  return registry.entries.filter((entry) => entryProbe(entry) !== null).length;
}

// ---- the public view --------------------------------------------------------------------------------

function hostOf(url: string | null): string | null {
  return url === null ? null : new URL(url).hostname;
}

/** The resource name of the registry singleton (dashboard.ui.v1.Registry). */
export const REGISTRY_NAME = 'registry';

/**
 * Every object below is written field by field in the IDL's field order (proto/dashboard/ui/v1/registry.proto), not
 * spread from the definitions, so the serialized body is what the wire profile writes whatever order a definition's
 * keys were typed in (test/wire-conformance.test.ts); a key a stage leaves out stays out.
 */
function tileMetricView(metric: TileMetricDef | null): TileMetricDef | null {
  if (metric === null) return null;
  return metric.kind === 'counter' ? { kind: metric.kind, name: metric.name } : { kind: metric.kind };
}

function stageView(stage: Stage): Stage {
  return {
    id: stage.id,
    name: stage.name,
    entry: stage.entry,
    ...(stage.workers === undefined ? {} : { workers: stage.workers }),
    signals: stage.signals,
    ...(stage.hold_signals === undefined ? {} : { hold_signals: stage.hold_signals }),
    ...(stage.counters === undefined ? {} : { counters: stage.counters }),
    ...(stage.analytics === undefined ? {} : { analytics: stage.analytics }),
    ...(stage.note === undefined ? {} : { note: stage.note }),
  };
}

/** The body of GetRegistry; no binding names or probe URLs. */
export function registryView(build: string, registry: RegistryDef = REGISTRY): Registry {
  return {
    name: REGISTRY_NAME,
    build,
    entry_groups: registry.entry_groups.map(({ id, name, order }): EntryGroup => ({ id, name, order })),
    flow_groups: registry.flow_groups.map(({ id, name, order }): FlowGroup => ({ id, name, order })),
    entries: registry.entries.map((entry): RegistryEntry => ({
      id: entry.id,
      name: entry.name,
      description: entry.description,
      group: entry.group,
      icon: entry.icon,
      accent: entry.accent,
      url: entry.url,
      access: entry.access,
      tile_metric: tileMetricView(entry.tile_metric),
      app_only_signals: entry.app_only_signals,
      order: entry.order,
      status_type: entry.status.type,
      host: hostOf(entry.url),
      scripts: registry.workers.filter((worker) => worker.entry === entry.id).map((worker) => worker.script),
    })),
    workers: registry.workers.map(({ script, entry, role }) => ({
      script,
      entry,
      role,
      flows: flowsOfScript(script, registry),
    })),
    resources: registry.resources.map(({ id, kind, name, entry, script }) =>
      script === undefined ? { id, kind, name, entry } : { id, kind, name, entry, script },
    ),
    flows: registry.flows.map((flow) => ({
      id: flow.id,
      name: flow.name,
      group: flow.group,
      description: flow.description,
      order: flow.order,
      stages: flow.stages.map(stageView),
      canary:
        flow.canary === null
          ? null
          : {
              id: flow.canary.id,
              runner: flow.canary.runner,
              stage_map: { delivery: flow.canary.stage_map.delivery, consumer: flow.canary.stage_map.consumer },
              fresh_hours: flow.canary.fresh_hours,
              scope_note: flow.canary.scope_note,
            },
    })),
  };
}

const serialized = new WeakMap<RegistryDef, Map<string, string>>();

/** registryView serialized once per build per isolate (the handler only passes the string through). */
export function registryBody(build: string, registry: RegistryDef = REGISTRY): string {
  let builds = serialized.get(registry);
  if (builds === undefined) {
    builds = new Map();
    serialized.set(registry, builds);
  }
  let body = builds.get(build);
  if (body === undefined) {
    body = JSON.stringify(registryView(build, registry));
    builds.set(build, body);
  }
  return body;
}
