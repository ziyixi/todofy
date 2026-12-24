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

/** The workflows Home reads on main, by their name in config/github-workflows.toml; each one's codes and metrics follow. */
const ACTIONS_WORKFLOW: Readonly<Record<string, string>> = {
  ci: ' CI 与发布',
  reconcile: '每日核对',
  content_config: '每日简报的内容配置发布',
  vps_drill: '干净 VPS 安装演练',
  account_drill: '新账户重建演练',
  code_backup: '代码仓库备份',
  infra_auto_apply: '基础设施自动应用',
  deploy_state: '线上状态记账',
  secrets_sync: '密钥同步',
  settings: '设置发布',
  deploy: '发布控制器',
  private_ops: '私有应用定时运维',
  dependency_audit: '依赖漏洞审计',
  branch_cleanup: '分支清理',
  tasks_mac: '「任务」的 Mac 应用发布',
};

const SIGNALS: Readonly<Record<string, string>> = {
  website_sync_stale: '网站内容检查已过期',
  website_sync_failed: '网站内容同步失败',
  website_sync_blocked: '网站内容同步被阻止',
  website_sync_unconfirmed: '网站内容同步结果未确认',
  website_sync_provider_unavailable: '网站同步凭据不可用',
  website_sync_unobserved: '网站同步状态暂时无法核对',
  // both apps
  host_never_seen: '主机尚未报告',
  host_stale: '主机报告延迟',
  host_missing: '主机报告中断',
  newsletter_unavailable: '每日简报的进程或 Pod 不可用',
  newsletter_paused: '每日简报的发布已排空或冻结',
  newsletter_unknown: '每日简报有待核对记录',
  newsletter_side_effect_unknown: '每日简报有可能已产生结果的待核对记录',
  newsletter_delivery_overdue: '每日简报投递逾期',
  newsletter_delivery_accepted: '最近邮件已由邮件服务接收',
  newsletter_delivery_rejected: '最近邮件发送被拒绝',
  newsletter_config_current: '与上次检查目标一致',
  newsletter_config_pending: '每日简报的配置等待激活',
  newsletter_config_failed: '每日简报的配置检查失败',
  newsletter_config_stale: '每日简报的配置检查延迟',
  newsletter_config_pinned: '每日简报的配置使用固定版本',
  newsletter_config_unobserved: '每日简报的配置尚未观测',
  deployment_pending: 'VPS 发布尚未就绪',
  workload_unready: 'VPS 有服务未就绪',
  workload_job_failed: 'VPS 定时任务或新版本送达失败',
  workload_image_pull_failed: 'VPS 有服务拉不到镜像',
  host_component_outdated: 'VPS 的 k3s 落后于钉住版本',
  workload_inventory_incomplete: 'VPS 工作负载清单不完整',
  disk_high: '服务器磁盘使用率偏高',
  memory_high: '服务器内存使用率偏高',
  // A probed app's own status (body ops_v1): its runtime behind the edge, and encrypted content left unlocked.
  runtime_unreachable: '服务运行时无法连接',
  encrypted_unlocked_long: '加密内容解锁过久',
  maintenance_mode: '维护模式已开启',
  guard_shed: '降载中',
  op_paused: '运维暂停中',
  setting_refused: '推上去的新配置没被采用',
  private_catalog_near_limit: '私有应用的登记信息快放满了',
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
  kv_backup_stale: 'KV 存储备份过旧',
  kv_copy_stale: 'KV 存储备份副本过旧',
  code_backup_stale: '代码仓库备份过旧',
  code_drill_stale: '代码仓库恢复演练过期',
  copy_retention_failed: '备份副本自动清理一直失败',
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
  mac_app_behind: '「任务」的 Mac 应用超过 6 小时没更新到最新版',
  // the watch app
  watches_broken: '有监视已失效',
  scheduler_stale: '调度已停止',
  notify_unsettled: '提醒交给「任务」未完成',
  // mailsort
  gmail_auth_failed: 'Gmail 授权失效，已停止分拣',
  gmail_not_configured: 'Gmail 尚未授权',
  breaker_tripped: '写入超限，已退回影子模式（只记录）',
  sync_stale: 'Gmail 同步已停止',
  ai_quota_exhausted: 'Workers AI 今日额度已用完，邮件顺延到明天',
  claude_not_configured: '邮件 › 分拣的 Claude API 尚未配置',
  claude_auth: '邮件 › 分拣的 Claude API 授权失败',
  claude_spend_limit: '邮件 › 分拣的 Claude 工作区已达到月度消费上限',
  prompt_changed: '分级提示词近期改过',
  claude_budget_exhausted: '邮件 › 分拣的本月模型预算已用完',
  claude_unavailable: '邮件 › 分拣的 Claude API 暂不可用',
  claude_bad_answer: '邮件 › 分拣的 Claude 返回格式无效',
  codex_not_configured: '邮件 › 分拣的 Codex 推理尚未配置',
  codex_auth: '邮件 › 分拣的 Codex 授权失败',
  codex_quota: '邮件 › 分拣的 Codex 订阅额度暂不可用',
  codex_unavailable: '邮件 › 分拣的 Codex 推理暂不可用',
  codex_bad_answer: '邮件 › 分拣的 Codex 返回格式无效',
  openai_not_configured: '邮件 › 分拣的 OpenAI API 尚未配置',
  openai_auth: '邮件 › 分拣的 OpenAI API 授权失败',
  openai_unavailable: '邮件 › 分拣的 OpenAI API 暂不可用',
  google_not_configured: '邮件 › 分拣的 Gemini API 尚未配置',
  google_auth: '邮件 › 分拣的 Gemini API 授权失败',
  google_unavailable: '邮件 › 分拣的 Gemini API 暂不可用',
  codex_gateway_unavailable: 'Codex 推理服务暂不可用',
  model_execution_unknown: '推理结果待核对',
  budget_premise_broken: '模型预算的前提被打破',
  codex_login_invalid: 'Codex 登录失效，网关调用被拒',
  provider_auth_failed: '模型路由的供应商 API 密钥被拒',
  anthropic_spend_80: 'Anthropic 本月估算已过模型路由上限的 80%',
  api_spend_limit: '供应商本月估算已到模型路由上限，调用已停',
  caller_spend_limit: '有调用方已到自己的月度上限',
  machine_credential_short: '每日简报的机器凭据过短',
  // recall
  device_stale: '有浏览器超过 24 小时未上传',
  archive_not_connected: '浏览记录还没连上 Dropbox 备份',
  archive_behind: 'Dropbox 备份落后超过 24 小时',
  archive_late: '有一天的追踪还没归档',
  ingest_not_configured: '没有配置接收令牌',
  ingest_silent: '很久没有收到追踪数据',
  no_captures: '昨天读过的页面没有收到正文',
  items_rejected: '近 24 小时有上传条目被拒收',
  storage_high: '存储接近预算',
  d1_store_over_limit: '有数据库超过登记的上限',
  r2_store_over_limit: '有存储桶超过登记的上限',
  upload_over_budget: '今日写入额度已用完，上传顺延',
  reads_over_budget: '今日读取额度已用完，变更 feed 已暂停',
  no_device: '尚无浏览器上传',
  // money
  ledger_stale: '超过两天没有收到新账',
  // memory
  memory_unread: '助理很久没有来读记忆',
  // flows
  run_failed: '有自动化流程运行失败',
  start_stuck: '有自动化流程的触发检查连续失败',
  // books
  conversion_stuck: '有书等了两小时还没开始转换',
  // storage
  provider_not_connected: 'Dropbox 尚未连接',
  provider_connection_invalid: 'Dropbox 授权已失效',
  provider_insufficient_space: 'Dropbox 空间不足',
  provider_unavailable: 'Dropbox 暂时不可用',
  provider_error: 'Dropbox 请求出错',
  quota_warning: '存储用量已达配额的 80%',
  quota_exceeded: '存储用量已达配额',
  scan_stale: '空间占用超过一周未重算',
  // every page that takes the owner's login (packages/edge-auth owner-app)
  access_not_configured: '网页登录的设置不全',
  // newsletter console
  ui_unavailable: '控制台页面不可用',
  upstream_not_configured: '没有配置 Newsletter 引擎的地址',
  // dashboard digest items
  usage_unavailable: '用量数据获取失败',
  usage_not_configured: '未配置用量查询令牌',
  config_drift: '线上配置与代码不一致',
  drift_unavailable: '配置漂移检查连续失败',
  guard_apply_failed: '降载设置下发失败',
  canary_start_failed: '金丝雀启动失败',
  canary_not_delivered: '金丝雀未投递',
  canary_consumer_failed: '金丝雀在「邮件 › 摘要」失败',
  canary_skipped: '金丝雀已跳过（未测试链路）',
  // Page only (info): CANARY_ENABLED=false.
  canary_disabled: '金丝雀已关闭',
  tick_stale: '定时检查已停止',
  agent_missing: 'Agent 已连续错过运维轮',
  connection_renewal: '连接快到期',
  ops_cap_exhausted: '运维调用用完了上限',
  ops_out_of_window: '运维时间窗外有调用',
  ops_policy_invalid: '运维策略缺失或无效',
  ...Object.fromEntries(
    Object.entries(ACTIONS_WORKFLOW).map(([name, label]) => [`actions_${name}_failed`, `main 上的${label}失败`]),
  ),
  actions_no_runner: 'GitHub 没给任务分到机器',
  actions_schedule_missed: '定时工作流超时没有运行',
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
  do_rows_read: 'Durable Objects 读取行数',
  do_rows_written: 'Durable Objects 写入行数',
  ai_neurons: 'Workers AI neurons',
  r2_class_a: 'R2 A 类操作',
  r2_class_b: 'R2 B 类操作',
  d1_storage: 'D1 存储（全部数据库）',
  d1_database_max: 'D1 最大单库',
  do_storage: 'Durable Objects 存储',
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
  owner_mcp: '经助理登记',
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

/** The same line while the last result is from before Home's last release and the new comparison is not done. */
export const DRIFT_COMPARING: { label: string; level: Level } = { label: '正在重新比对', level: 'unknown' };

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
  deployment_paused: { label: '每日简报的发布已排空或冻结', normal: false },
  // the watch app: its reminders go to Tasks (the TASKS binding, Tasks' TaskInbox)
  notifications: { label: '通知「任务」', normal: true },
  mode_limited: { label: '未启用正式模式', normal: false },
};

/** A mode's label and whether its current value is the usual one. */
export function modeInfo(name: string, value: boolean): { label: string; usual: boolean } {
  const known = Object.hasOwn(MODES, name) ? MODES[name] : undefined;
  return { label: known ? known.label : name, usual: known ? known.normal === value : !value };
}

type CounterKind = 'count' | 'seconds' | 'bytes' | 'tokens' | 'days' | 'percent' | 'usd' | 'id';
interface CounterDef {
  label: string;
  kind: CounterKind;
}
/** A counter's Chinese name and kind: a count unless it says otherwise. */
const counter = (label: string, kind: CounterKind = 'count'): CounterDef => ({ label, kind });
const COUNTERS: Readonly<Record<string, CounterDef>> = {
  database_ready: counter('数据库可用'),
  change_sequence: counter('最近变更序号'),
  // Fleet and Newsletter
  heartbeat_age_seconds: counter('距主机报告', 'seconds'),
  newsletter_config_last_attempt_at: counter('最近配置检查时间'),
  newsletter_config_last_success_at: counter('最近配置成功时间'),
  newsletter_config_attempt_age_seconds: counter('距配置检查', 'seconds'),
  disk_used_percent: counter('磁盘使用率', 'percent'),
  memory_used_percent: counter('内存使用率', 'percent'),
  queued_count: counter('排队'),
  inflight_count: counter('进行中'),
  unknown_count: counter('未确认完成记录'),
  unknown_revision: counter('记录批次'),
  unknown_interrupted_activities: counter('运行中断记录'),
  unknown_packets: counter('采编待核对'),
  unknown_workflow_attempts: counter('工作流待核对'),
  unknown_delivery: counter('邮件投递待核对'),
  // Mail Hero
  jobs_pending: counter('待处理任务'),
  jobs_failed: counter('失败任务'),
  parse_failed: counter('解析失败'),
  delivery_failed: counter('投递失败'),
  active_subscriptions: counter('当前订阅'),
  policy_error: counter('策略错误'),
  blocked_waiting: counter('阻断等待'),
  paused_waiting: counter('暂停等待'),
  oldest_pending_age_seconds: counter('最久待处理', 'seconds'),
  capacity_used_bytes: counter('已用容量', 'bytes'),
  capacity_limit_bytes: counter('容量上限', 'bytes'),
  logical_bytes: counter('逻辑数据量', 'bytes'),
  requests_24h: counter('近一天的请求'),
  failed_requests_24h: counter('近一天出错的请求'),
  archived_days: counter('已归档天数'),
  // Books, Piano, Programs and Flows
  books: counter('书'),
  waiting_books: counter('等待转换的书'),
  pieces: counter('曲谱'),
  programs: counter('程序'),
  calls_24h: counter('近一天的调用'),
  flows: counter('流程'),
  active_runs: counter('在跑的次数'),
  failed_runs: counter('没做成的次数'),
  stuck_flows: counter('没能开始的流程'),
  ingest_today_messages: counter('今日收件'),
  ingest_today_bytes: counter('今日收件大小', 'bytes'),
  ingest_limit_messages: counter('每日收件上限'),
  ingest_limit_bytes: counter('每日收件大小上限', 'bytes'),
  // Todofy
  active_events: counter('处理中事件'),
  attention_events: counter('需处理事件'),
  received_24h: counter('24 小时收到'),
  oldest_due_age_seconds: counter('最久到期', 'seconds'),
  gemini_used_tokens: counter('模型已用 token', 'tokens'),
  gemini_reserved_tokens: counter('模型预留 token', 'tokens'),
  gemini_token_budget: counter('模型 token 预算', 'tokens'),
  gemini_calls: counter('模型调用'),
  backup_age_seconds: counter('距上次备份', 'seconds'),
  // A backup's verification and second copy (备份 shows them as facts, never as numbers)
  backup_verify_at_ms: counter('上次备份校验时间'),
  backup_verify_ok: counter('上次备份校验通过'),
  backup_verify_backup_at_ms: counter('被校验备份完成时间'),
  second_copy_at_ms: counter('第二副本完成时间'),
  second_copy_backup_at_ms: counter('第二副本所含备份时间'),
  // second_copy_missing's metric: the files of the last complete copy found gone or changed in Dropbox
  copy_missing: counter('缺失或变了的文件'),
  // Storage's refused application keys: today's (UTC) count, and machine_auth_refused's larger day
  machine_refused_today: counter('今日拒绝的未知密钥'),
  refused: counter('一天内拒绝次数'),
  // backup_verify_failed's metrics: each problem the verification found, counted by its code
  manifest_missing: counter('清单缺失'),
  manifest_invalid: counter('清单无效'),
  too_many_parts: counter('分片过多'),
  part_missing: counter('缺失的分片'),
  sha256_mismatch: counter('SHA-256 不符的分片'),
  rows_mismatch: counter('行数不符的分片'),
  storage_error: counter('存储读写出错'),
  // second_copy_failed's metric: the code the copy's job failed with; second_copy_stale's
  caller_not_allowed: counter('「存储」未允许'),
  quota_exceeded: counter('Dropbox 配额已满'),
  object_too_large: counter('对象过大'),
  bad_request: counter('请求无效'),
  key_invalid: counter('对象键无效'),
  copy_conflict: counter('同名对象内容不同'),
  part_mismatch: counter('分片与清单不符'),
  too_many_objects: counter('对象过多'),
  storage_not_connected: counter('「存储」未连接 Dropbox'),
  storage_restoring: counter('「存储」正在恢复'),
  list_failed: counter('读不到已有的副本'),
  has_copy: counter('有副本（1 是）'),
  // restore_drill_failed's metric: the code the newest restore drill ended with (@ziyixi/backup-kit drill.ts; part_missing
  // and storage_error above); restore_drill_stale's has_passed; both's age_hours. store_not_empty is also
  // maintenance_mode's, on an app that serves without an older backup's rows
  invalid_backup: counter('备份名无效'),
  backup_not_found: counter('找不到完整备份'),
  backup_unreadable: counter('备份清单读不了'),
  backup_unsupported: counter('当前版本无法恢复这份备份'),
  store_not_empty: counter('已有数据，备份没有恢复'),
  restore_running: counter('另一次恢复未完成'),
  part_hash_mismatch: counter('分片 SHA-256 不符'),
  part_unreadable: counter('分片读不了'),
  part_rows_mismatch: counter('分片行数不符'),
  row_mismatch: counter('写入后读回不符'),
  insert_failed: counter('写入失败'),
  verification_failed: counter('恢复后核对不符'),
  drill_timeout: counter('演练超时'),
  restore_failed: counter('恢复失败'),
  backups_not_bound: counter('备份桶未绑定'),
  has_passed: counter('通过过（1 是）'),
  // second_copy_retention_held's metrics: why Mail Hero's rolling retention holds, and for how long
  lineage_changed: counter('有另一条快照链（1 是）'),
  lineage_unchecked: counter('无法核对快照来源（1 是）'),
  hold_days_left: counter('暂停还剩', 'days'),
  carryover_open: counter('前几天仍待处理的邮件'),
  // vault_copy_stale's and vault_copy_unchecked's metrics: the held credentials the offline copy lacks the current value of
  credentials_unmatched: counter('副本里没有当前值的凭据'),
  credentials_reported: counter('报告指纹的凭据'),
  fingerprints_invalid: counter('副本指纹读不出（1 是）'),
  // capability_unreported's metrics: how long each declared capability has gone unreported
  backup_unreported_hours: counter('备份未上报（小时）'),
  second_copy_unreported_hours: counter('第二副本未上报（小时）'),
  restore_drill_unreported_days: counter('恢复演练未上报', 'days'),
  // Tasks' GTD counts (its daily row, counts only)
  inbox_open: counter('收件箱开放'),
  inbox_oldest_days: counter('收件箱最老', 'days'),
  overdue: counter('逾期'),
  completed_7d: counter('近 7 天完成'),
  review_age_days: counter('距上次回顾', 'days'),
  // Tasks' Mac app against its update feed (tasks/worker/src/mac-app.ts); mac_app_behind's metrics
  mac_app_build: counter('Mac 应用在用版本号', 'id'),
  mac_feed_build: counter('最新发布版本号', 'id'),
  mac_report_age_hours: counter('距 Mac 应用上次报告（小时）'),
  behind_hours: counter('已落后（小时）'),
  // the watch app
  watches_active: counter('正常监视'),
  watches_paused: counter('已暂停监视'),
  watches_broken: counter('失效监视'),
  watches_failing: counter('检查失败的监视'),
  changes_new: counter('新变化'),
  fetches_today: counter('今日抓取'),
  notifications_pending: counter('待发提醒'),
  intents_open: counter('未交给「任务」的提醒'),
  intents_sent_today: counter('今日交给「任务」'),
  // mailsort
  decided_today: counter('今日判断'),
  applied_today: counter('今日打标签'),
  unsure_today: counter('今日拿不准'),
  review_pending: counter('待审'),
  pending: counter('待处理'),
  gmail_calls_today: counter('今日 Gmail 请求'),
  neurons_today: counter('今日 neurons'),
  neuron_budget: counter('neuron 预算'),
  claude_spent_usd: counter('Claude 本月估算费用', 'usd'),
  claude_monthly_limit_usd: counter('Claude 配置月上限', 'usd'),
  claude_input_tokens: counter('Claude 本月输入总计 token（含缓存）', 'tokens'),
  claude_cache_read_tokens: counter('Claude 本月缓存读取 token', 'tokens'),
  claude_cache_write_tokens: counter('Claude 本月缓存写入 token', 'tokens'),
  claude_output_tokens: counter('Claude 本月输出 token（含思考）', 'tokens'),
  claude_thinking_tokens: counter('Claude 本月思考 token', 'tokens'),
  // Mailsort's comparison run (mailsort/docs/design.md "Comparison model"), last seven UTC days
  comparison_7d_total: counter('对照模型 7 天对照邮件'),
  comparison_7d_agree: counter('对照模型 7 天判断一致'),
  comparison_7d_p1_missed: counter('对照模型 7 天漏判 P1'),
  comparison_7d_p1_extra: counter('对照模型 7 天多判 P1'),
  comparison_7d_failed: counter('对照模型 7 天未答'),
  // model-router's own provider estimates and key refusals (model-router/docs/design.md "Ops signals")
  anthropic_estimated_month_usd: counter('Anthropic 本月估算', 'usd'),
  // model-router's checks of contracts/model-budget-v1's premises (budget_premise_broken and its counters)
  budget_calls_over_bound_month: counter('本月超过单次上限的调用'),
  budget_batches_over_reservation_month: counter('本月超过预留的批量'),
  calls_over_bound: counter('超过单次上限的调用'),
  batches_over_reservation: counter('超过预留的批量'),
  openai_estimated_month_usd: counter('OpenAI 本月估算', 'usd'),
  gemini_estimated_month_usd: counter('Gemini 本月估算', 'usd'),
  anthropic_auth_failures: counter('Anthropic 密钥连续被拒'),
  openai_auth_failures: counter('OpenAI 密钥连续被拒'),
  gemini_auth_failures: counter('Gemini 密钥连续被拒'),
  last_sync_minutes: counter('距上次同步（分钟）'),
  // Signals' metrics every app may use (ops-v1 README's signal table).
  count: counter('数量'),
  age_seconds: counter('距今', 'seconds'),
  age_hours: counter('距今（小时）'),
  has_backup: counter('有完整备份（1 是）'),
  has_drill: counter('演练通过过（1 是）'),
  hours: counter('小时'),
  minutes: counter('分钟'),
  failures: counter('连续失败'),
  seconds_left: counter('剩余', 'seconds'),
  used_bytes: counter('已用', 'bytes'),
  limit_bytes: counter('上限', 'bytes'),
  waiting_deliveries: counter('等待投递'),
  current_blocked: counter('当前阻断'),
  auto_recheck: counter('自动复查（1 是）'),
  percent: counter('比例', 'percent'),
  capacity_accounting_available: counter('容量统计可用（1 是）'),
  // access_not_configured's: the Worker settings that let no owner in (packages/edge-auth owner-app)
  access_issuer: counter('ACCESS_ISSUER 缺少或不合格（1 是）'),
  access_audience: counter('ACCESS_AUDIENCE 缺少或不合格（1 是）'),
  access_owner: counter('ACCESS_OWNER 缺少或不合格（1 是）'),
  access_owner_aliases: counter('ACCESS_OWNER_ALIASES 不合格（1 是）'),
  dev_auth_bypass: counter('DEV_AUTH_BYPASS 在线上开着（1 是）'),
  // Mail Hero's pending_stale and Todofy's due_backlog; Personal MCP's subscription_rejected; the website sync's run
  oldest_age_seconds: counter('最久待处理', 'seconds'),
  rpc_code: counter('RPC 错误码', 'id'),
  run_id: counter('运行编号', 'id'),
  // GitHub Actions on main (worker github-actions.ts): the failed run's conclusion as 1, its workflow; the reads' failures
  failure: counter('失败（1 是）'),
  startup_failure: counter('未能启动（1 是）'),
  workflow_id: counter('工作流编号', 'id'),
  failed_job: counter('失败的任务', 'id'),
  failed_step: counter('失败的步骤', 'id'),
  failed_job_2: counter('第 2 个失败的任务', 'id'),
  failed_step_2: counter('第 2 个任务失败的步骤', 'id'),
  failed_job_3: counter('第 3 个失败的任务', 'id'),
  failed_step_3: counter('第 3 个任务失败的步骤', 'id'),
  rate_limited: counter('被限流（1 是）'),
  workflows_disabled: counter('被停用的工作流'),
  // actions_schedule_missed's metrics: how many, and each one's hours since GitHub last started it by itself, by its
  // name in config/github-workflows.toml
  workflows_overdue: counter('超时没有运行的工作流'),
  ...Object.fromEntries(
    Object.entries(ACTIONS_WORKFLOW).map(([name, label]) => [
      `${name}_hours`,
      counter(`${label.trim()}距上次运行（小时）`),
    ]),
  ),
  // The private repository's own, which its release receipt reports (config/github-workflows.toml)
  private_branch_cleanup_hours: counter('私有仓库分支清理距上次运行（小时）'),
  // actions_no_runner's: how many wait for a machine of GitHub's, the longest wait, and each one's
  workflows_waiting: counter('在等机器的工作流'),
  waiting_hours: counter('最久等了（小时）'),
  ...Object.fromEntries(
    Object.entries(ACTIONS_WORKFLOW).map(([name, label]) => [
      `${name}_waiting_hours`,
      counter(`${label.trim()}等机器（小时）`),
    ]),
  ),
  // Home's own conditions (worker digest.ts, guardrails/conditions.ts and selftest.ts, ops-policy.ts)
  minutes_since: counter('距上次检查（分钟）'),
  total: counter('差异合计'),
  ...Object.fromEntries(Object.entries(DRIFT_CATEGORY).map(([category, label]) => [category, counter(label)])),
  consecutive_failures: counter('连续失败'),
  consecutive_failed_days: counter('连续失败', 'days'),
  http_status: counter('HTTP 状态码', 'id'),
  last_http_status: counter('最近 HTTP 状态码', 'id'),
  attempts: counter('投递尝试'),
  timed_out: counter('超时（1 是）'),
  used: counter('已用'),
  stores_over_limit: counter('超过登记上限的数据'),
  limit: counter('上限'),
  projected: counter('预计用量'),
  projected_percent: counter('预计比例', 'percent'),
  namespaces: counter('偏高的命名空间'),
  baseline: counter('基线'),
  ratio: counter('为基线的倍数'),
  days_left: counter('预计还能用', 'days'),
  period_days_left: counter('账期还剩', 'days'),
  rate: counter('每天约'),
  rate_days: counter('日均取样', 'days'),
  remaining_at_period_end: counter('账期末预计剩余'),
  window_extra: counter('预期窗口多用'),
  windows: counter('进行中的预期窗口'),
  remaining_after_window: counter('窗口结束后预计剩余'),
  hours_left: counter('剩余（小时）'),
  manual: counter('手动（1 是）'),
  calls: counter('窗口外调用'),
  agent: counter('运维 agent 用完上限（次）'),
  owner: counter('你用完上限（次）'),
  missing: counter('策略缺失（1 是）'),
  selftest_case: counter('自检场景（序号）'),
  // Todofy's model budget (gemini_budget_80/95)
  used_tokens: counter('已用 token', 'tokens'),
  reserved_tokens: counter('预留 token', 'tokens'),
  budget_tokens: counter('token 预算', 'tokens'),
  // the watch app's notify_unsettled
  open: counter('未完成'),
  failed: counter('失败'),
  // recall's no_captures, storage_high, reads_over_budget
  visits: counter('访问'),
  used_mib: counter('已用（MiB）'),
  budget_mib: counter('预算（MiB）'),
  rows_read: counter('读取行'),
  budget: counter('预算'),
  // Tasks' review_overdue
  days: counter('已过', 'days'),
  // Fleet's newsletter_side_effect_unknown: its records that may include a delivery.
  delivery: counter('投递相关'),
  // Storage (its namespaces and quota)
  total_bytes: counter('总占用', 'bytes'),
  tier_a_bytes: counter('A 档占用', 'bytes'),
  tier_b_bytes: counter('B 档占用', 'bytes'),
  namespace_count: counter('命名空间'),
  quota_limit_bytes: counter('配额', 'bytes'),
  // Personal MCP (its connection facts show them; 全部计数 never lists them)
  accepted_deliveries: counter('已接收投递'),
  failed_deliveries: counter('失败投递'),
  pending_deliveries: counter('待投递'),
  open_work: counter('进行中的工作'),
  waiting_work: counter('等待中的工作'),
  unhandled_work_reports: counter('未处理的工作报告'),
  // recall
  visits_today: counter('今日访问'),
  texts_today: counter('今日正文'),
  rows_written_today: counter('今日写入行'),
  rows_read_today: counter('今日读取行'),
};

export function counterInfo(name: string): CounterDef {
  return Object.hasOwn(COUNTERS, name) ? (COUNTERS[name] as CounterDef) : counter(name);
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

/** Why a part is held: the owner's own shed as the guard names it, else the signal that holds it. */
export const heldLabel = (code: string): string =>
  Object.hasOwn(GUARD_REASONS, code) ? (GUARD_REASONS[code] as string) : signalLabel(code);

/** A second copy's state other than done (dashboard.ui.v1 SecondCopy's `status`, Home's own copy). */
export const COPY_STATUS: Readonly<Record<string, string>> = {
  not_configured: '未配置',
  waiting: '等待复制',
  copying: '正在复制',
  failed: '复制失败',
};

/** The code a second copy's job failed with (@ziyixi/backup-copy COPY_FAILURES) in words; an unknown one as it is. */
const COPY_FAILURES: Readonly<Record<string, string>> = {
  storage_error: '「存储」出错',
  caller_not_allowed: '「存储」还没有允许它复制',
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
  // What a new account's app waits for before it can fetch its old copy back.
  storage_not_connected: '「存储」还没有连接 Dropbox',
  storage_restoring: '「存储」正在恢复自己的备份',
  list_failed: '读不到 Dropbox 里已有的副本',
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
      work_watch_checks: '网页监视的动态检查',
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
  consuming: '等待「邮件 › 摘要」',
  done: '已结束',
};

export const CANARY_STAGE: Readonly<Record<CanaryStage, string>> = {
  start: '启动',
  delivery: '投递',
  consumer: '邮件 › 摘要处理',
};

export const CANARY_KIND: Readonly<Record<CanaryKind, string>> = { scheduled: '定时', manual: '手动' };

/** Canary failure, skip and waiting codes from both apps and the dashboard. */
export function canaryCodeLabel(code: string): string {
  const http = /^http_(\d{3})$/.exec(code);
  if (http) return `HTTP ${http[1] as string}`;
  return lookup(
    {
      timeout: '超过 2 小时未完成',
      not_seen: '邮件 › 摘要未收到',
      unknown_event: '邮件 › 收件找不到该事件',
      unreachable: '应用无法连接',
      unavailable: '应用不可用',
      busy: '应用繁忙',
      invalid_input: '请求被拒绝',
      invalid_output: '返回格式无效',
      status_unavailable: '没有可用的应用状态',
      canary_producer_missing: '邮件 › 收件未提供金丝雀功能',
      canary_consumer_missing: '邮件 › 摘要未提供金丝雀功能',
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
      processing_paused: '邮件 › 摘要的处理已暂停',
      retry_wait: '等待重试',
      network_error: '网络错误',
      retry_window_expired: '重试窗口已过',
      canary_cancelled: '投递已取消',
      canary_side_effect_blocked: '邮件 › 摘要阻止了副作用',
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
  restore_running: 'Home 正在取回并恢复自己的备份；要先把「存储」连接到 Dropbox，之后会自己做完',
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
