/**
 * Chinese labels for every machine code the page shows (docs/design.md §8). Codes are open-ended in
 * ops-v1 (new signals, counters, reasons may appear), so every lookup falls back to the raw code.
 */
import type { ApiErrorCode } from '../api/client';
import type {
  AppErrorCode,
  CanaryKind,
  CanaryOutcome,
  CanaryPhase,
  CanaryStage,
  OpsSeverity,
  QuotaPeriod,
  QuotaResource,
  QuotaUnit,
  UsageState,
} from '../../../worker/src/api-types.ts';
import type {
  CanaryBadge,
  DriftCategory,
  DriftFinding,
  DriftState,
  Level,
  StatusSourceType,
} from '../../../worker/src/api-types.ts';
import { formatBytesBinary, formatDuration, formatNumber } from './format';

/** Visual tone of a status; always rendered together with a text label. */
export type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'neutral';

function lookup(table: Readonly<Record<string, string>>, code: string): string {
  return Object.hasOwn(table, code) ? (table[code] as string) : code;
}

/** Sources that are not registry entries (digest items of the dashboard itself and of the account). */
export const PLATFORM_SOURCES: Readonly<Record<string, string>> = { dashboard: '个人控制台', cloudflare: 'Cloudflare' };

/**
 * The shared level vocabulary (docs/design-v2.md §2): always shape + word, never colour alone.
 * `link` has no mark (the tile shows its host); `unmonitored` is a hollow circle.
 */
export const LEVEL: Readonly<Record<Level, { word: string; tone: Tone }>> = {
  ok: { word: '正常', tone: 'ok' },
  held: { word: '已暂停', tone: 'info' },
  warning: { word: '需关注', tone: 'warn' },
  critical: { word: '故障', tone: 'danger' },
  unknown: { word: '未知', tone: 'neutral' },
  link: { word: '仅链接', tone: 'neutral' },
  unmonitored: { word: '未接入', tone: 'neutral' },
};

const REASONS: Readonly<Record<string, string>> = {
  unreachable: '无法连接',
  http_status: 'HTTP 状态异常',
  // The probe got the expected status with another media type: something else than the app's Worker answered.
  content_type: '响应类型不符',
  idle: '长时间没有请求',
  never_checked: '尚未检查',
  tick_stale: '定时检查已停止',
  error_rate: '错误率偏高',
  stale: '数据已过期',
  app_down: '应用报告不可用',
  app_degraded: '应用报告降级',
  never_seen: '还没有观察到请求',
  timeout: '请求超时',
  network_error: '网络错误',
  canary_failed: '金丝雀在这一阶段失败',
};

/** Why an entry is not ok (EntryState.reason): one of REASONS or a signal code. */
export function reasonLabel(code: string): string {
  return Object.hasOwn(REASONS, code) ? (REASONS[code] as string) : signalLabel(code);
}

/** How an entry's status is obtained (an app page's 这个应用). */
export const STATUS_SOURCE: Readonly<Record<StatusSourceType, string>> = {
  ops_v1: 'ops-v1 状态接口',
  public_http: '公开地址探测',
  analytics: 'Cloudflare 分析数据',
  self: '本面板的巡检',
  link_only: '仅链接（受 Access 保护，不探测）',
  none: '未接入监控',
};

export const CANARY_BADGE: Readonly<Record<CanaryBadge, { label: string; tone: Tone }>> = {
  verified: { label: '已验证', tone: 'ok' },
  failed: { label: '金丝雀失败', tone: 'danger' },
  held: { label: '已暂停未验证', tone: 'info' },
  unverified: { label: '未验证', tone: 'neutral' },
};

export const HEALTH: Readonly<Record<string, { label: string; tone: Tone }>> = {
  ok: { label: '正常', tone: 'ok' },
  degraded: { label: '降级', tone: 'warn' },
  down: { label: '不可用', tone: 'danger' },
};

export const SEVERITY: Readonly<Record<OpsSeverity, { label: string; tone: Tone }>> = {
  critical: { label: '严重', tone: 'danger' },
  warning: { label: '警告', tone: 'warn' },
  info: { label: '提示', tone: 'info' },
};

const SIGNALS: Readonly<Record<string, string>> = {
  website_sync_stale: '网站内容检查已过期',
  website_sync_failed: '网站内容同步失败',
  website_sync_blocked: '网站内容同步被阻止',
  website_sync_unconfirmed: '网站内容同步结果未确认',
  website_sync_provider_unavailable: '无法读取网站同步记录',
  // both apps
  host_never_seen: '主机尚未报告',
  host_stale: '主机报告延迟',
  host_missing: '主机报告中断',
  newsletter_unavailable: 'Newsletter 进程或 Pod 不可用',
  newsletter_paused: 'Newsletter 发布已排空或冻结',
  newsletter_unknown: 'Newsletter 有待核对记录',
  newsletter_side_effect_unknown: 'Newsletter 有可能已产生结果的待核对记录',
  newsletter_delivery_overdue: 'Newsletter 每日投递逾期',
  newsletter_delivery_accepted: '最近邮件已由邮件服务接收',
  newsletter_delivery_rejected: '最近邮件发送被拒绝',
  newsletter_config_current: '与上次检查目标一致',
  newsletter_config_pending: 'Newsletter 配置等待激活',
  newsletter_config_failed: 'Newsletter 配置检查失败',
  newsletter_config_stale: 'Newsletter 配置检查延迟',
  newsletter_config_pinned: 'Newsletter 配置使用固定版本',
  newsletter_config_unobserved: 'Newsletter 配置尚未观测',
  release_held: '发布暂停待处理',
  release_failed: '发布失败',
  release_in_progress: '发布进行中',
  runtime_drift: 'VPS 配置有差异',
  runtime_repair_manual: 'VPS 修复需要处理',
  runtime_comparison_unavailable: 'VPS 配置检查未完成',
  ops_channel_invalid: 'VPS 运维通道配置无效',
  deployment_pending: 'VPS 发布尚未就绪',
  workload_unready: 'VPS 有服务未就绪',
  workload_job_failed: 'VPS 定时任务上次运行失败',
  workload_image_pull_failed: 'VPS 有服务拉不到镜像',
  host_component_outdated: 'VPS 的 k3s 或 connector 落后于钉住版本',
  workload_inventory_incomplete: 'VPS 工作负载清单不完整',
  disk_high: '服务器磁盘使用率偏高',
  memory_high: '服务器内存使用率偏高',
  // A probed app's own status (body ops_v1): its runtime behind the edge, and encrypted content left unlocked.
  runtime_unreachable: '服务运行时无法连接',
  encrypted_unlocked_long: '加密内容解锁过久',
  maintenance_mode: '维护模式已开启',
  guard_shed: '降载中',
  op_paused: '运维暂停中',
  status_unavailable: '状态读取失败',
  subscription_rejected: '订阅请求被拒绝',
  source_unavailable: '来源状态读取失败',
  backup_active: '备份进行中',
  backup_stale: '备份过旧',
  backup_verify_failed: '备份校验未通过',
  backup_verify_due: '该做备份校验了',
  second_copy_failed: '第二副本复制失败',
  second_copy_stale: '第二副本过旧',
  second_copy_retention_held: '第二副本暂停滚动保留',
  second_copy_missing: '第二副本缺文件',
  vault_copy_stale: '离线副本与在用凭据不一致',
  vault_copy_unchecked: '离线副本无法核对',
  restore_drill_failed: '恢复演练未通过',
  restore_drill_stale: '恢复演练过期',
  vps_backup_stale: 'VPS 备份过旧',
  vps_copy_stale: 'VPS 备份副本过旧',
  code_backup_stale: '代码仓库备份过旧',
  code_drill_stale: '代码仓库恢复演练过期',
  machine_auth_refused: '存储拒绝了大量未知密钥',
  capability_unreported: '声明的能力没有上报',
  cluster_degraded: 'k3s 集群降级',
  cluster_unavailable: 'k3s 集群不可用',
  cluster_unknown: 'k3s 集群状态未知',
  // Mail Hero
  capacity_70: '存储容量超过 70%',
  capacity_85: '存储容量超过 85%',
  capacity_95: '存储容量超过 95%',
  endpoint_blocked: '投递目标已阻断',
  pending_stale: '待处理任务积压',
  parse_failed: '邮件解析失败',
  endpoint_paused: '投递目标已暂停',
  delivery_failed: '投递失败',
  policy_error: '策略错误',
  force_send_paused: '强制暂停投递（部署变量）',
  send_paused: '投递已暂停（设置）',
  ingest_quota_80: '今日收件额度超过 80%',
  forwarding_off: '未转发（仅归档或无目标）',
  inbound_silent: '36 小时没有收件',
  ingest_rejecting: '今日有拒收',
  // Todofy
  attention: '有需要处理的事件',
  due_backlog: '到期事件积压',
  processing_paused: '处理已暂停',
  gemini_budget_80: '模型预算超过 80%',
  gemini_budget_95: '模型预算超过 95%',
  backup_failed: '上次备份失败',
  backup_disabled: '备份未启用',
  // Tasks
  gtd_stale: 'GTD 统计超过 48 小时未更新',
  review_overdue: '每周回顾已超过 10 天',
  // the watch app
  watches_broken: '有监视已失效',
  scheduler_stale: '调度已停止',
  notify_unsettled: '提醒交给 Tasks 未完成',
  // mailsort
  gmail_auth_failed: 'Gmail 授权失效，已停止分拣',
  gmail_not_configured: 'Gmail 尚未授权',
  breaker_tripped: '写入超限，已退回影子模式（只记录）',
  sync_stale: 'Gmail 同步已停止',
  ai_quota_exhausted: 'Workers AI 今日额度已用完，邮件顺延到明天',
  claude_not_configured: 'Mailsort Claude API 尚未配置',
  claude_auth: 'Mailsort Claude API 授权失败',
  claude_spend_limit: 'Mailsort Claude 工作区已达到月度消费上限',
  prompt_changed: '分级提示词近期改过',
  claude_budget_exhausted: 'Mailsort 本月模型预算已用完',
  claude_unavailable: 'Mailsort Claude API 暂不可用',
  claude_bad_answer: 'Mailsort Claude 返回格式无效',
  codex_not_configured: 'Mailsort Codex 推理尚未配置',
  codex_auth: 'Mailsort Codex 授权失败',
  codex_quota: 'Mailsort Codex 订阅额度暂不可用',
  codex_unavailable: 'Mailsort Codex 推理暂不可用',
  codex_bad_answer: 'Mailsort Codex 返回格式无效',
  codex_gateway_unavailable: 'Codex 推理服务暂不可用',
  model_execution_unknown: '推理结果待核对',
  budget_premise_broken: '模型预算的前提被打破',
  codex_login_invalid: 'Codex 登录失效，网关调用被拒',
  provider_auth_failed: 'Router 供应商 API 密钥被拒',
  anthropic_spend_80: 'Anthropic 本月估算已过 Router 上限的 80%',
  api_spend_limit: '供应商本月估算已到 Router 上限，调用已停',
  caller_spend_limit: '有调用方已到自己的月度上限',
  machine_credential_short: 'Newsletter 机器凭据过短',
  // recall
  device_stale: '有浏览器超过 24 小时未上传',
  archive_not_connected: '浏览记录还没连上 Dropbox 备份',
  archive_behind: 'Dropbox 备份落后超过 24 小时',
  no_captures: '昨天读过的页面没有收到正文',
  items_rejected: '近 24 小时有上传条目被拒收',
  storage_high: '存储接近预算',
  upload_over_budget: '今日写入额度已用完，上传顺延',
  reads_over_budget: '今日读取额度已用完，变更 feed 已暂停',
  no_device: '尚无浏览器上传',
  // storage
  provider_not_connected: 'Dropbox 尚未连接',
  provider_connection_invalid: 'Dropbox 授权已失效',
  provider_insufficient_space: 'Dropbox 空间不足',
  provider_unavailable: 'Dropbox 暂时不可用',
  provider_error: 'Dropbox 请求出错',
  quota_warning: '存储用量已达配额的 80%',
  quota_exceeded: '存储用量已达配额',
  scan_stale: '空间占用超过一周未重算',
  // newsletter console
  access_not_configured: '控制台访问控制未配置',
  ui_unavailable: '控制台页面不可用',
  upstream_not_configured: '控制台未配置 Newsletter 地址',
  // dashboard digest items
  usage_unavailable: '用量数据获取失败',
  usage_not_configured: '未配置用量查询令牌',
  config_drift: '线上配置与代码不一致',
  drift_unavailable: '配置漂移检查连续失败',
  guard_apply_failed: '降载设置下发失败',
  canary_start_failed: '金丝雀启动失败',
  canary_not_delivered: '金丝雀未投递',
  canary_consumer_failed: '金丝雀在 Todofy 失败',
  canary_skipped: '金丝雀已跳过（未测试链路）',
  // Page only (info): CANARY_ENABLED=false.
  canary_disabled: '金丝雀已关闭',
  tick_stale: '定时检查已停止',
  actions_ci_failed: 'main 上的 CI 与发布失败',
  actions_reconcile_failed: 'main 上的每日核对失败',
  actions_content_config_failed: 'main 上的 Newsletter 内容配置发布失败',
  actions_vps_drill_failed: 'main 上的干净 VPS 安装演练失败',
  actions_account_drill_failed: 'main 上的新账户重建演练失败',
  actions_code_backup_failed: 'main 上的代码仓库备份失败',
  actions_workflow_disabled: 'main 上有必须保持开启的工作流被停用',
  actions_unavailable: 'GitHub Actions 状态读取失败',
  app_unreachable: '应用无法连接',
  app_down: '应用不可用',
  do_namespace_duration_high: '单个 Durable Object 命名空间时长偏高',
};

const DAEMON_STATES: Readonly<Record<string, string>> = {
  inactive: '未运行',
  failed: '失败',
  missing: '缺失',
  unknown: '状态未知',
  activating: '启动中',
  deactivating: '停止中',
};

/**
 * Signal, digest item or banner code → Chinese; `<quota id>_high` / `_projected_high` / `_anomaly` / `_exhaustion`
 * (Home's usage history) → Chinese.
 */
export function signalLabel(code: string): string {
  if (Object.hasOwn(SIGNALS, code)) return SIGNALS[code] as string;
  // Fleet's daemon_<service>_<state>: a systemd service on the host, by name.
  const daemon = /^daemon_([a-z0-9_]+)_(inactive|failed|missing|unknown|activating|deactivating)$/.exec(code);
  if (daemon) return `系统服务 ${daemon[1]} ${DAEMON_STATES[daemon[2] as string]}`;
  const offTrack = /^collector_off_track(?:_([a-z0-9_]+))?$/.exec(code);
  if (offTrack) return offTrack[1] ? `collector off track (${offTrack[1]})` : 'collector off track';
  const history = /^(.+)_(anomaly|exhaustion)$/.exec(code);
  if (history && isQuotaId(history[1] as string)) {
    const name = QUOTA[history[1] as QuotaResource];
    return `${name}${/[A-Za-z]$/.test(name) ? ' ' : ''}${history[2] === 'anomaly' ? '昨天用量异常偏高' : '预计账期内用完'}`;
  }
  const projected = /^(.+)_projected_high$/.exec(code);
  if (projected && isQuotaId(projected[1] as string)) {
    const name = QUOTA[projected[1] as QuotaResource];
    return `${name}${/[A-Za-z]$/.test(name) ? ' ' : ''}预计本账期将超出上限`;
  }
  const quota = /^(.+)_high$/.exec(code);
  if (quota && isQuotaId(quota[1] as string)) {
    const name = QUOTA[quota[1] as QuotaResource];
    // A name ending in Latin letters ("Workers AI neurons") keeps a space before the Chinese.
    return `${name}${/[A-Za-z]$/.test(name) ? ' ' : ''}用量高`;
  }
  return code;
}

export const QUOTA: Readonly<Record<QuotaResource, string>> = {
  workers_requests: 'Workers 请求',
  workers_cpu_ms: 'Workers CPU 时间',
  d1_rows_read: 'D1 读取行数',
  d1_rows_written: 'D1 写入行数',
  do_requests: 'Durable Objects 请求',
  do_duration: 'Durable Objects 时长',
  do_rows_read: 'Durable Objects SQLite 读取行数',
  do_rows_written: 'Durable Objects SQLite 写入行数',
  ai_neurons: 'Workers AI neurons',
  r2_class_a: 'R2 A 类操作',
  r2_class_b: 'R2 B 类操作',
  d1_storage: 'D1 存储（全部数据库）',
  d1_database_max: 'D1 最大单库',
  do_storage: 'Durable Objects SQLite 存储',
  r2_storage: 'R2 存储',
};

/** Each quota's unit (the Worker's allowances, worker/src/limits.ts), for the usage history, which carries none. */
export const QUOTA_UNIT: Readonly<Record<QuotaResource, QuotaUnit>> = {
  workers_requests: 'requests',
  workers_cpu_ms: 'milliseconds',
  d1_rows_read: 'rows',
  d1_rows_written: 'rows',
  do_requests: 'requests',
  do_duration: 'gb_seconds',
  do_rows_read: 'rows',
  do_rows_written: 'rows',
  ai_neurons: 'neurons',
  r2_class_a: 'operations',
  r2_class_b: 'operations',
  d1_storage: 'bytes',
  d1_database_max: 'bytes',
  do_storage: 'bytes',
  r2_storage: 'bytes',
};

/** Who registered a window of expected usage. */
export const WINDOW_VIA: Readonly<Record<'owner_home' | 'agent' | 'owner_mcp', string>> = {
  owner_home: '你在 Home 上登记',
  agent: '运维 agent 登记',
  owner_mcp: '经 Duet 登记',
};

export function isQuotaId(value: string): value is QuotaResource {
  return Object.hasOwn(QUOTA, value);
}

export const PERIODS: Readonly<Record<QuotaPeriod, { title: string; note: string }>> = {
  daily: { title: '每日', note: '每天 00:00 UTC 重置' },
  monthly: { title: '每月', note: 'UTC 自然月累计' },
  storage: { title: '存储', note: '当前占用，不随日期重置' },
};

export const USAGE_STATUS: Readonly<Record<UsageState, { label: string; tone: Tone }>> = {
  ok: { label: '最新', tone: 'ok' },
  stale: { label: '数据过期', tone: 'warn' },
  unavailable: { label: '无法获取', tone: 'danger' },
  not_configured: { label: '未配置', tone: 'warn' },
};

/** Usage fetch errors (`http_<n>` included). */
export function usageErrorLabel(code: string): string {
  const http = /^http_(\d{3})$/.exec(code);
  if (http) {
    const status = http[1] as string;
    if (status === '401' || status === '403') return `HTTP ${status}：令牌无效或权限不足`;
    return `HTTP ${status}`;
  }
  return lookup(
    {
      graphql_error: 'GraphQL 返回错误',
      network_error: '网络错误',
      timeout: '请求超时',
      invalid_response: '响应格式无效',
      not_configured: '未配置令牌',
    },
    code,
  );
}

/** The drift panel's status line (配置漂移). */
export const DRIFT_STATUS: Readonly<Record<DriftState, { label: string; level: Level }>> = {
  ok: { label: '无配置差异', level: 'ok' },
  drift: { label: '与代码不一致', level: 'warning' },
  never_checked: { label: '尚未检查', level: 'unknown' },
  not_configured: { label: '未配置令牌', level: 'warning' },
  failing: { label: '检查失败', level: 'critical' },
};

export const DRIFT_CATEGORY: Readonly<Record<DriftCategory, string>> = {
  scripts: 'Worker',
  custom_domains: '自定义域名',
  routes: '区域路由',
  crons: '定时触发',
  bindings: '绑定与密钥',
  workers_dev: 'workers.dev / 预览',
  personal: '个人值未设为密钥',
  account_changes: '最近账户操作',
};

/** How an account change was authenticated (the audit log's actor.context). */
const CHANGE_VIA: Readonly<Record<string, string>> = {
  dash: '控制台',
  oauth: 'wrangler 登录',
  api_key: 'Global API Key',
  api: 'API',
  origin_ca_key: 'Origin CA Key',
};

const CHANGE_ACTION: Readonly<Record<string, string>> = { create: '新建', update: '修改', delete: '删除' };

/** What differs, in words: names and types only, never a value. */
export function driftFindingText(
  finding: Pick<DriftFinding, 'category' | 'script' | 'kind' | 'expected' | 'actual'>,
): string {
  if (finding.category === 'personal') return `应为密钥（secret_text），线上为 ${finding.actual ?? '?'}`;
  if (finding.category === 'account_changes') {
    // actual is `create 1, delete 5`.
    const actions = (finding.actual ?? '').split(', ').map((part) => {
      const [action = '', count = '?'] = part.split(' ');
      return `${CHANGE_ACTION[action] ?? action} ${count} 次`;
    });
    return `经${CHANGE_VIA[finding.script] ?? finding.script}：${actions.join('、')}`;
  }
  if (finding.kind === 'missing')
    return finding.expected ? `代码中有（${finding.expected}），线上没有` : '代码中有，线上没有';
  if (finding.kind === 'extra')
    return finding.actual ? `线上有（${finding.actual}），代码中没有` : '线上有，代码中没有';
  return `代码为 ${finding.expected ?? '?'}，线上为 ${finding.actual ?? '?'}`;
}

/** Drift check failures: the usage codes plus the drift-only ones. */
const DRIFT_ERRORS: Readonly<Record<string, string>> = {
  api_error: 'API 返回失败',
  incomplete: '当天未完成',
  bad_account: '账户 ID 无效',
  too_large: '线上名称超过存储上限',
};

export function driftErrorLabel(code: string): string {
  return Object.hasOwn(DRIFT_ERRORS, code) ? lookup(DRIFT_ERRORS, code) : usageErrorLabel(code);
}

export const APP_ERRORS: Readonly<Record<AppErrorCode, string>> = {
  unavailable: '不可用',
  busy: '繁忙',
  invalid_input: '输入被拒绝',
  timeout: '超时',
  invalid_output: '返回格式无效',
  not_configured: '未配置',
};

export function appErrorLabel(code: string): string {
  return lookup(APP_ERRORS, code);
}

const MODES: Readonly<Record<string, { label: string; normal: boolean }>> = {
  maintenance: { label: '维护模式', normal: false },
  force_send_paused: { label: '强制暂停投递', normal: false },
  send_paused: { label: '暂停投递', normal: false },
  forwarding: { label: '转发', normal: true },
  backup_active: { label: '备份进行中', normal: false },
  processing_paused: { label: '暂停处理', normal: false },
  deployment_paused: { label: 'Newsletter 发布已排空或冻结', normal: false },
  // the watch app: its reminders go to Tasks (the TASKS binding, Tasks' TaskInbox)
  notifications: { label: '通知 Tasks', normal: true },
  mode_limited: { label: '未启用正式模式', normal: false },
};

/** A mode's label and whether its current value is the usual one. */
export function modeInfo(name: string, value: boolean): { label: string; usual: boolean } {
  const known = Object.hasOwn(MODES, name) ? MODES[name] : undefined;
  return { label: known ? known.label : name, usual: known ? known.normal === value : !value };
}

type CounterKind = 'count' | 'seconds' | 'bytes' | 'tokens' | 'days' | 'percent' | 'usd' | 'id';
const COUNTERS: Readonly<Record<string, { label: string; kind: CounterKind }>> = {
  database_ready: { label: '数据库可用', kind: 'count' },
  change_sequence: { label: '最近变更序号', kind: 'count' },
  // Fleet and Newsletter
  heartbeat_age_seconds: { label: '距主机报告', kind: 'seconds' },
  newsletter_config_last_attempt_at: { label: '最近配置检查时间', kind: 'count' },
  newsletter_config_last_success_at: { label: '最近配置成功时间', kind: 'count' },
  newsletter_config_attempt_age_seconds: { label: '距配置检查', kind: 'seconds' },
  disk_used_percent: { label: '磁盘使用率', kind: 'percent' },
  memory_used_percent: { label: '内存使用率', kind: 'percent' },
  queued_count: { label: '排队', kind: 'count' },
  inflight_count: { label: '进行中', kind: 'count' },
  unknown_count: { label: '未确认完成记录', kind: 'count' },
  unknown_revision: { label: '记录批次', kind: 'count' },
  unknown_interrupted_activities: { label: '运行中断记录', kind: 'count' },
  unknown_packets: { label: '采编待核对', kind: 'count' },
  unknown_workflow_attempts: { label: '工作流待核对', kind: 'count' },
  unknown_notion_entities: { label: 'Notion 备份创建待核对', kind: 'count' },
  unknown_notion_versions: { label: 'Notion 备份更新待核对', kind: 'count' },
  unknown_delivery: { label: '邮件投递待核对', kind: 'count' },
  // Mail Hero
  jobs_pending: { label: '待处理任务', kind: 'count' },
  jobs_failed: { label: '失败任务', kind: 'count' },
  parse_failed: { label: '解析失败', kind: 'count' },
  delivery_failed: { label: '投递失败', kind: 'count' },
  active_subscriptions: { label: '当前订阅', kind: 'count' },
  policy_error: { label: '策略错误', kind: 'count' },
  blocked_waiting: { label: '阻断等待', kind: 'count' },
  paused_waiting: { label: '暂停等待', kind: 'count' },
  oldest_pending_age_seconds: { label: '最久待处理', kind: 'seconds' },
  capacity_used_bytes: { label: '已用容量', kind: 'bytes' },
  capacity_limit_bytes: { label: '容量上限', kind: 'bytes' },
  logical_bytes: { label: '逻辑数据量', kind: 'bytes' },
  ingest_today_messages: { label: '今日收件', kind: 'count' },
  ingest_today_bytes: { label: '今日收件大小', kind: 'bytes' },
  ingest_limit_messages: { label: '每日收件上限', kind: 'count' },
  ingest_limit_bytes: { label: '每日收件大小上限', kind: 'bytes' },
  // Todofy
  active_events: { label: '处理中事件', kind: 'count' },
  attention_events: { label: '需处理事件', kind: 'count' },
  received_24h: { label: '24 小时收到', kind: 'count' },
  oldest_due_age_seconds: { label: '最久到期', kind: 'seconds' },
  gemini_used_tokens: { label: '模型已用 token', kind: 'tokens' },
  gemini_reserved_tokens: { label: '模型预留 token', kind: 'tokens' },
  gemini_token_budget: { label: '模型 token 预算', kind: 'tokens' },
  gemini_calls: { label: '模型调用', kind: 'count' },
  backup_age_seconds: { label: '距上次备份', kind: 'seconds' },
  // A backup's verification and second copy (备份 shows them as facts, never as numbers)
  backup_verify_at_ms: { label: '上次备份校验时间', kind: 'count' },
  backup_verify_ok: { label: '上次备份校验通过', kind: 'count' },
  backup_verify_backup_at_ms: { label: '被校验备份完成时间', kind: 'count' },
  second_copy_at_ms: { label: '第二副本完成时间', kind: 'count' },
  second_copy_backup_at_ms: { label: '第二副本所含备份时间', kind: 'count' },
  // second_copy_missing's metric: the files of the last complete copy found gone or changed in Dropbox
  copy_missing: { label: '缺失或变了的文件', kind: 'count' },
  // Storage's refused application keys: today's (UTC) count, and machine_auth_refused's larger day
  machine_refused_today: { label: '今日拒绝的未知密钥', kind: 'count' },
  refused: { label: '一天内拒绝次数', kind: 'count' },
  // backup_verify_failed's metrics: each problem the verification found, counted by its code
  manifest_missing: { label: '清单缺失', kind: 'count' },
  manifest_invalid: { label: '清单无效', kind: 'count' },
  too_many_parts: { label: '分片过多', kind: 'count' },
  part_missing: { label: '缺失的分片', kind: 'count' },
  sha256_mismatch: { label: 'SHA-256 不符的分片', kind: 'count' },
  rows_mismatch: { label: '行数不符的分片', kind: 'count' },
  storage_error: { label: '存储读写出错', kind: 'count' },
  // second_copy_failed's metric: the code the copy's job failed with; second_copy_stale's
  caller_not_allowed: { label: 'Storage 未允许', kind: 'count' },
  quota_exceeded: { label: 'Dropbox 配额已满', kind: 'count' },
  object_too_large: { label: '对象过大', kind: 'count' },
  bad_request: { label: '请求无效', kind: 'count' },
  key_invalid: { label: '对象键无效', kind: 'count' },
  copy_conflict: { label: '同名对象内容不同', kind: 'count' },
  part_mismatch: { label: '分片与清单不符', kind: 'count' },
  too_many_objects: { label: '对象过多', kind: 'count' },
  has_copy: { label: '有副本（1 是）', kind: 'count' },
  // restore_drill_failed's metric: the code the newest restore drill ended with (@ziyixi/backup-kit drill.ts; part_missing
  // and storage_error above); restore_drill_stale's has_passed; both's age_hours
  invalid_backup: { label: '备份名无效', kind: 'count' },
  backup_not_found: { label: '找不到完整备份', kind: 'count' },
  backup_unreadable: { label: '备份清单读不了', kind: 'count' },
  backup_unsupported: { label: '当前版本无法恢复这份备份', kind: 'count' },
  store_not_empty: { label: '演练对象里已有数据', kind: 'count' },
  restore_running: { label: '另一次恢复未完成', kind: 'count' },
  part_hash_mismatch: { label: '分片 SHA-256 不符', kind: 'count' },
  part_unreadable: { label: '分片读不了', kind: 'count' },
  part_rows_mismatch: { label: '分片行数不符', kind: 'count' },
  row_mismatch: { label: '写入后读回不符', kind: 'count' },
  insert_failed: { label: '写入失败', kind: 'count' },
  verification_failed: { label: '恢复后核对不符', kind: 'count' },
  drill_timeout: { label: '演练超时', kind: 'count' },
  restore_failed: { label: '恢复失败', kind: 'count' },
  backups_not_bound: { label: '备份桶未绑定', kind: 'count' },
  has_passed: { label: '通过过（1 是）', kind: 'count' },
  // second_copy_retention_held's metrics: why Mail Hero's rolling retention holds, and for how long
  lineage_changed: { label: '有另一条快照链（1 是）', kind: 'count' },
  lineage_unchecked: { label: '无法核对快照来源（1 是）', kind: 'count' },
  hold_days_left: { label: '暂停还剩', kind: 'days' },
  carryover_open: { label: '前几天仍待处理的邮件', kind: 'count' },
  // vault_copy_stale's and vault_copy_unchecked's metrics: the held credentials the offline copy lacks the current value of
  credentials_unmatched: { label: '副本里没有当前值的凭据', kind: 'count' },
  credentials_reported: { label: '报告指纹的凭据', kind: 'count' },
  fingerprints_invalid: { label: '副本指纹读不出（1 是）', kind: 'count' },
  // capability_unreported's metrics: how long each declared capability has gone unreported
  backup_unreported_hours: { label: '备份未上报（小时）', kind: 'count' },
  second_copy_unreported_hours: { label: '第二副本未上报（小时）', kind: 'count' },
  restore_drill_unreported_days: { label: '恢复演练未上报', kind: 'days' },
  // Tasks' GTD counts (its daily row, counts only)
  inbox_open: { label: '收件箱开放', kind: 'count' },
  inbox_oldest_days: { label: '收件箱最老', kind: 'days' },
  overdue: { label: '逾期', kind: 'count' },
  completed_7d: { label: '近 7 天完成', kind: 'count' },
  review_age_days: { label: '距上次回顾', kind: 'days' },
  // the watch app
  watches_active: { label: '正常监视', kind: 'count' },
  watches_paused: { label: '已暂停监视', kind: 'count' },
  watches_broken: { label: '失效监视', kind: 'count' },
  watches_failing: { label: '检查失败的监视', kind: 'count' },
  changes_new: { label: '新变化', kind: 'count' },
  fetches_today: { label: '今日抓取', kind: 'count' },
  notifications_pending: { label: '待发提醒', kind: 'count' },
  intents_open: { label: '未交给 Tasks 的提醒', kind: 'count' },
  intents_sent_today: { label: '今日交给 Tasks', kind: 'count' },
  // mailsort
  decided_today: { label: '今日判断', kind: 'count' },
  applied_today: { label: '今日打标签', kind: 'count' },
  unsure_today: { label: '今日拿不准', kind: 'count' },
  review_pending: { label: '待审', kind: 'count' },
  pending: { label: '待处理', kind: 'count' },
  gmail_calls_today: { label: '今日 Gmail 请求', kind: 'count' },
  neurons_today: { label: '今日 neurons', kind: 'count' },
  neuron_budget: { label: 'neuron 预算', kind: 'count' },
  claude_spent_usd: { label: 'Claude 本月估算费用', kind: 'usd' },
  claude_monthly_limit_usd: { label: 'Claude 配置月上限', kind: 'usd' },
  claude_input_tokens: { label: 'Claude 本月输入总计 token（含缓存）', kind: 'tokens' },
  claude_cache_read_tokens: { label: 'Claude 本月缓存读取 token', kind: 'tokens' },
  claude_cache_write_tokens: { label: 'Claude 本月缓存写入 token', kind: 'tokens' },
  claude_output_tokens: { label: 'Claude 本月输出 token（含思考）', kind: 'tokens' },
  claude_thinking_tokens: { label: 'Claude 本月思考 token', kind: 'tokens' },
  // Mailsort's comparison run (mailsort/docs/design.md "Comparison model"), last seven UTC days
  comparison_7d_total: { label: '对照模型 7 天对照邮件', kind: 'count' },
  comparison_7d_agree: { label: '对照模型 7 天判断一致', kind: 'count' },
  comparison_7d_p1_missed: { label: '对照模型 7 天漏判 P1', kind: 'count' },
  comparison_7d_p1_extra: { label: '对照模型 7 天多判 P1', kind: 'count' },
  comparison_7d_failed: { label: '对照模型 7 天未答', kind: 'count' },
  // model-router's own provider estimates and key refusals (model-router/docs/design.md "Ops signals")
  anthropic_estimated_month_usd: { label: 'Anthropic 本月 Router 估算', kind: 'usd' },
  // model-router's checks of contracts/model-budget-v1's premises (budget_premise_broken and its counters)
  budget_calls_over_bound_month: { label: '本月超过单次上限的调用', kind: 'count' },
  budget_batches_over_reservation_month: { label: '本月超过预留的批量', kind: 'count' },
  calls_over_bound: { label: '超过单次上限的调用', kind: 'count' },
  batches_over_reservation: { label: '超过预留的批量', kind: 'count' },
  openai_estimated_month_usd: { label: 'OpenAI 本月 Router 估算', kind: 'usd' },
  gemini_estimated_month_usd: { label: 'Gemini 本月 Router 估算', kind: 'usd' },
  anthropic_auth_failures: { label: 'Anthropic 密钥连续被拒', kind: 'count' },
  openai_auth_failures: { label: 'OpenAI 密钥连续被拒', kind: 'count' },
  gemini_auth_failures: { label: 'Gemini 密钥连续被拒', kind: 'count' },
  last_sync_minutes: { label: '距上次同步（分钟）', kind: 'count' },
  // Signals' metrics every app may use (ops-v1 README's signal table).
  count: { label: '数量', kind: 'count' },
  age_seconds: { label: '距今', kind: 'seconds' },
  age_hours: { label: '距今（小时）', kind: 'count' },
  has_backup: { label: '有完整备份（1 是）', kind: 'count' },
  has_drill: { label: '演练通过过（1 是）', kind: 'count' },
  hours: { label: '小时', kind: 'count' },
  minutes: { label: '分钟', kind: 'count' },
  failures: { label: '连续失败', kind: 'count' },
  seconds_left: { label: '剩余', kind: 'seconds' },
  used_bytes: { label: '已用', kind: 'bytes' },
  limit_bytes: { label: '上限', kind: 'bytes' },
  waiting_deliveries: { label: '等待投递', kind: 'count' },
  current_blocked: { label: '当前阻断', kind: 'count' },
  auto_recheck: { label: '自动复查（1 是）', kind: 'count' },
  percent: { label: '比例', kind: 'percent' },
  capacity_accounting_available: { label: '容量统计可用（1 是）', kind: 'count' },
  // Mail Hero's pending_stale and Todofy's due_backlog; Personal MCP's subscription_rejected; the website sync's run
  oldest_age_seconds: { label: '最久待处理', kind: 'seconds' },
  rpc_code: { label: 'RPC 错误码', kind: 'id' },
  run_id: { label: '运行编号', kind: 'id' },
  // GitHub Actions on main (worker github-actions.ts): the failed run's conclusion as 1, its workflow; the reads' failures
  failure: { label: '失败（1 是）', kind: 'count' },
  startup_failure: { label: '未能启动（1 是）', kind: 'count' },
  workflow_id: { label: '工作流编号', kind: 'id' },
  rate_limited: { label: '被限流（1 是）', kind: 'count' },
  workflows_disabled: { label: '被停用的工作流', kind: 'count' },
  // Home's own conditions (worker digest.ts, guardrails/conditions.ts and selftest.ts, ops-policy.ts)
  minutes_since: { label: '距上次检查（分钟）', kind: 'count' },
  total: { label: '差异合计', kind: 'count' },
  ...Object.fromEntries(
    Object.entries(DRIFT_CATEGORY).map(([category, label]) => [category, { label, kind: 'count' as const }]),
  ),
  consecutive_failures: { label: '连续失败', kind: 'count' },
  consecutive_failed_days: { label: '连续失败', kind: 'days' },
  http_status: { label: 'HTTP 状态码', kind: 'id' },
  last_http_status: { label: '最近 HTTP 状态码', kind: 'id' },
  attempts: { label: '投递尝试', kind: 'count' },
  timed_out: { label: '超时（1 是）', kind: 'count' },
  used: { label: '已用', kind: 'count' },
  limit: { label: '上限', kind: 'count' },
  projected: { label: '预计用量', kind: 'count' },
  projected_percent: { label: '预计比例', kind: 'percent' },
  namespaces: { label: '偏高的命名空间', kind: 'count' },
  baseline: { label: '基线', kind: 'count' },
  ratio: { label: '为基线的倍数', kind: 'count' },
  days_left: { label: '预计还能用', kind: 'days' },
  period_days_left: { label: '账期还剩', kind: 'days' },
  rate: { label: '每天约', kind: 'count' },
  rate_days: { label: '日均取样', kind: 'days' },
  remaining_at_period_end: { label: '账期末预计剩余', kind: 'count' },
  window_extra: { label: '预期窗口多用', kind: 'count' },
  windows: { label: '进行中的预期窗口', kind: 'count' },
  remaining_after_window: { label: '窗口结束后预计剩余', kind: 'count' },
  hours_left: { label: '剩余（小时）', kind: 'count' },
  manual: { label: '手动（1 是）', kind: 'count' },
  calls: { label: '窗口外调用', kind: 'count' },
  agent: { label: '运维 agent 用完上限（次）', kind: 'count' },
  owner: { label: '你用完上限（次）', kind: 'count' },
  missing: { label: '策略缺失（1 是）', kind: 'count' },
  selftest_case: { label: '自检场景（序号）', kind: 'count' },
  // Todofy's model budget (gemini_budget_80/95)
  used_tokens: { label: '已用 token', kind: 'tokens' },
  reserved_tokens: { label: '预留 token', kind: 'tokens' },
  budget_tokens: { label: 'token 预算', kind: 'tokens' },
  // the watch app's notify_unsettled
  open: { label: '未完成', kind: 'count' },
  failed: { label: '失败', kind: 'count' },
  // recall's no_captures, storage_high, reads_over_budget
  visits: { label: '访问', kind: 'count' },
  used_mib: { label: '已用（MiB）', kind: 'count' },
  budget_mib: { label: '预算（MiB）', kind: 'count' },
  rows_read: { label: '读取行', kind: 'count' },
  budget: { label: '预算', kind: 'count' },
  // Tasks' review_overdue
  days: { label: '已过', kind: 'days' },
  // Fleet's newsletter_side_effect_unknown splits its batch: records that may include a delivery, and Notion writes.
  delivery: { label: '投递相关', kind: 'count' },
  notion: { label: 'Notion 写入', kind: 'count' },
  // Storage (its namespaces and quota)
  total_bytes: { label: '总占用', kind: 'bytes' },
  tier_a_bytes: { label: 'A 档占用', kind: 'bytes' },
  tier_b_bytes: { label: 'B 档占用', kind: 'bytes' },
  namespace_count: { label: '命名空间', kind: 'count' },
  quota_limit_bytes: { label: '配额', kind: 'bytes' },
  // Personal MCP (its connection facts show them; 全部计数 never lists them)
  accepted_deliveries: { label: '已接收投递', kind: 'count' },
  failed_deliveries: { label: '失败投递', kind: 'count' },
  pending_deliveries: { label: '待投递', kind: 'count' },
  open_work: { label: '进行中的工作', kind: 'count' },
  waiting_work: { label: '等待中的工作', kind: 'count' },
  unhandled_work_reports: { label: '未处理的工作报告', kind: 'count' },
  // recall
  visits_today: { label: '今日访问', kind: 'count' },
  texts_today: { label: '今日正文', kind: 'count' },
  rows_written_today: { label: '今日写入行', kind: 'count' },
  rows_read_today: { label: '今日读取行', kind: 'count' },
};

export function counterInfo(name: string): { label: string; kind: CounterKind } {
  return Object.hasOwn(COUNTERS, name)
    ? (COUNTERS[name] as { label: string; kind: CounterKind })
    : { label: name, kind: 'count' };
}

/**
 * Whether a counter or metric has a Chinese name. The page never shows an unnamed key inline: those go under one
 * folded 原始计数 (components/ui.tsx RawCounts).
 */
export function isKnownCounter(name: string): boolean {
  return Object.hasOwn(COUNTERS, name);
}

/** A counter value in its kind: bytes binary, seconds as a duration, the rest as numbers. */
export function counterValue(name: string, value: number): string {
  const { kind } = counterInfo(name);
  if (kind === 'bytes') return formatBytesBinary(value);
  if (kind === 'seconds') return value === 0 ? '无' : formatDuration(value * 1000);
  if (kind === 'days') return `${formatNumber(value)} 天`;
  if (kind === 'percent') return `${formatNumber(value)}%`;
  if (kind === 'usd') return `US$ ${value.toFixed(2)}`;
  if (kind === 'id') return value === 0 ? '无' : String(value);
  return formatNumber(value);
}

/** The short form a tile or stage shows for one counter ("今日收件 37", "24 小时 41 封"). */
export function counterShort(name: string, value: number): string {
  if (name === 'ingest_today_messages') return `今日 ${formatNumber(value)} 封`;
  if (name === 'received_24h') return `24 小时 ${formatNumber(value)} 封`;
  if (name === 'review_pending') return `待审 ${formatNumber(value)} 封`;
  return `${counterInfo(name).label} ${counterValue(name, value)}`;
}

const GUARD_REASONS: Readonly<Record<string, string>> = {
  owner_shed: '手动降载',
  owner_clear: '手动解除',
  quota_normal: '配额正常',
  usage_unknown: '无最新用量，不会自动降载',
};

/** A second copy's state other than done (dashboard.ui.v1 SecondCopy's `status`, Home's own copy). */
export const COPY_STATUS: Readonly<Record<string, string>> = {
  not_configured: '未配置',
  waiting: '等待复制',
  copying: '正在复制',
  failed: '复制失败',
};

/** The code a second copy's job failed with (@ziyixi/backup-copy COPY_FAILURES) in words; an unknown one as it is. */
const COPY_FAILURES: Readonly<Record<string, string>> = {
  storage_error: 'Storage 出错',
  caller_not_allowed: 'Storage 还没有允许它复制',
  quota_exceeded: 'Dropbox 配额已满',
  object_too_large: '对象过大',
  bad_request: '请求无效',
  key_invalid: '对象键无效',
  copy_conflict: 'Dropbox 里同名对象内容不同',
  part_missing: '备份的分片缺失',
  part_mismatch: '分片与清单不符',
  manifest_missing: '备份清单缺失',
  manifest_invalid: '备份清单无效',
  too_many_objects: '对象过多',
};

export function copyFailureLabel(code: string): string {
  return Object.hasOwn(COPY_FAILURES, code) ? (COPY_FAILURES[code] as string) : code;
}

/** `quota_<resource id>` → "配额：<resource>"; unknown reasons stay raw. */
export function guardReasonLabel(reason: string): string {
  if (Object.hasOwn(GUARD_REASONS, reason)) return GUARD_REASONS[reason] as string;
  const quota = /^quota_(.+)$/.exec(reason);
  if (quota && isQuotaId(quota[1] as string)) return `配额：${QUOTA[quota[1] as QuotaResource]}`;
  return reason;
}

export function deferredJobLabel(job: string): string {
  return lookup(
    {
      raw_reconcile: '原件对账',
      lifecycle_retention: '保留期清理',
      canary_cleanup: '金丝雀清理',
      weekly_backup: '每日备份',
      retention: '过期数据清理',
      metrics_rollup: '指标汇总',
      scheduled_checks: '定时检查',
      daily_sweep: '每日整理',
      // Personal MCP's (personal-mcp/worker/src/guard.ts DEFERRED_JOBS)
      source_checks: '事件来源检查',
      work_watch_checks: 'Watch 动态检查',
    },
    job,
  );
}

export const CANARY_OUTCOME: Readonly<Record<CanaryOutcome, { label: string; tone: Tone }>> = {
  ok: { label: '成功', tone: 'ok' },
  failed: { label: '失败', tone: 'danger' },
  skipped: { label: '已跳过', tone: 'warn' },
};

export const CANARY_PHASE: Readonly<Record<CanaryPhase, string>> = {
  starting: '启动中',
  delivering: '投递中',
  consuming: '等待 Todofy',
  done: '已结束',
};

export const CANARY_STAGE: Readonly<Record<CanaryStage, string>> = {
  start: '启动',
  delivery: '投递',
  consumer: 'Todofy 处理',
};

export const CANARY_KIND: Readonly<Record<CanaryKind, string>> = { scheduled: '定时', manual: '手动' };

/** Canary failure, skip and waiting codes from both apps and the dashboard. */
export function canaryCodeLabel(code: string): string {
  const http = /^http_(\d{3})$/.exec(code);
  if (http) return `HTTP ${http[1] as string}`;
  return lookup(
    {
      timeout: '超过 2 小时未完成',
      not_seen: 'Todofy 未收到',
      unknown_event: 'Mail Hero 找不到该事件',
      unreachable: '应用无法连接',
      unavailable: '应用不可用',
      busy: '应用繁忙',
      invalid_input: '请求被拒绝',
      invalid_output: '返回格式无效',
      status_unavailable: '没有可用的应用状态',
      canary_producer_missing: 'Mail Hero 未提供金丝雀功能',
      canary_consumer_missing: 'Todofy 未提供金丝雀功能',
      canary_disabled: '金丝雀已关闭，未再尝试启动',
      send_paused: '投递已强制暂停',
      settings_paused: '投递已在设置中暂停',
      endpoint_paused: '投递目标已暂停',
      endpoint_blocked: '投递目标已阻断',
      paused: '投递已暂停',
      maintenance: '维护模式',
      backup_active: '备份进行中',
      no_endpoint: '没有投递目标',
      capacity: '容量不足',
      processing_paused: 'Todofy 处理已暂停',
      retry_wait: '等待重试',
      network_error: '网络错误',
      retry_window_expired: '重试窗口已过',
      canary_cancelled: '投递已取消',
      canary_side_effect_blocked: 'Todofy 阻止了副作用',
      llm_quota: '模型配额不足',
      llm_budget_exhausted: '模型预算已用完',
    },
    code,
  );
}

/** Shown on the canary button, in the canary section and as the 409 answer's fallback message. */
export const CANARY_DISABLED_TEXT = '金丝雀已关闭（DASHBOARD_CANARY_ENABLED=false）';

export const API_ERRORS: Readonly<Record<ApiErrorCode, string>> = {
  unauthorized: '登录已过期，请刷新页面',
  access_not_configured: '访问控制未配置',
  not_configured: '页面安全密钥未配置',
  csrf_failed: '页面安全校验失败，请刷新页面后重试',
  bad_request: '请求格式无效',
  not_found: '接口不存在',
  method_not_allowed: '请求方法不允许',
  canary_active: '已有金丝雀正在运行',
  canary_disabled: CANARY_DISABLED_TEXT,
  canary_limit: '今天的手动运行次数已用完',
  attention_changed: '这项提醒已发生变化，请刷新后重新查看',
  refresh_required: '请刷新页面后选择要操作的服务',
  restore_running: '正在从备份恢复，完成后再试',
  store_not_empty: '只能恢复到没有数据的 Home 存储',
  backup_not_found: '找不到这份完整备份',
  backup_unsupported: '当前版本无法恢复这份备份',
  passkey_registration_closed: '通行密钥登记窗口未开启',
  passkey_limit: '通行密钥已达上限，请先移除一个',
  passkey_exists: '这个设备的通行密钥已登记',
  no_passkeys: '还没有登记通行密钥',
  passkey_refused: '通行密钥验证未通过，请重新验证',
  passkey_required: '这个操作需要先用通行密钥验证',
  passkey_precondition: '这个通行密钥操作现在做不了',
  ops_refused: '运维护栏拒绝了这个操作，什么也没有改变',
  usage_window_limit: '已有 8 个未结束的用量窗口，请先结束一个',
  unavailable: '服务暂时不可用',
  internal: '服务出错了，请稍后刷新页面',
};
