/**
 * The incident inbox's closed codes in Chinese (worker/src/ops-home.ts, guardrails/gate.ts): item states, connections,
 * the inbox's events, plan types, runs and their verification, the switches and the incidents, and every refusal the
 * guardrails or a passkey answer. A code not listed here is shown as it is, never guessed.
 */
import type { OpsActivity, OpsItem, OpsPlanOption } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { reasonText } from './jobs';
import { APP_ERRORS, type Tone } from './labels';
import type { PasskeyFailure } from './passkey';

export type ItemState = OpsItem['state'];

export const ITEM_STATE: Readonly<Record<ItemState, { label: string; tone: Tone }>> = {
  new: { label: '新发现', tone: 'info' },
  in_progress: { label: '处理中', tone: 'info' },
  fixed_pending_verify: { label: '已修复，待验证', tone: 'info' },
  closed: { label: '已关闭', tone: 'neutral' },
  harmless: { label: '已确认无害', tone: 'ok' },
  needs_owner: { label: '需要你处理', tone: 'warn' },
  approved_pending_fix: { label: '已批准，待修复', tone: 'info' },
  shelved: { label: '已搁置', tone: 'neutral' },
};

/** The 事项 tab's filters, in order: every open item first. */
export const ITEM_FILTERS: readonly { readonly state: ItemState | null; readonly label: string }[] = [
  { state: null, label: '未关闭' },
  { state: 'needs_owner', label: '需要你处理' },
  { state: 'new', label: '新发现' },
  { state: 'in_progress', label: '处理中' },
  { state: 'fixed_pending_verify', label: '待验证' },
  { state: 'approved_pending_fix', label: '待修复' },
  { state: 'shelved', label: '已搁置' },
  { state: 'harmless', label: '无害' },
  { state: 'closed', label: '已关闭' },
];

export const VIA: Readonly<Record<OpsActivity['via'] | 'system', string>> = {
  ops: 'Agent',
  ops_owner: '经 /ops-owner（通常是助理）',
  home: '你在 Home 上',
  system: 'Home 自动',
};

/** The inbox's events and the guardrails' own writes (an operation is named by its app's title instead). */
const EVENTS: Readonly<Record<string, string>> = {
  start: '开始处理',
  fixed: '标记为已修复',
  harmless: '确认无害',
  escalate: '转给你，附修复方案',
  verified: '验证通过，已关闭',
  verify_failed: '验证未通过',
  approve: '批准方案',
  auto_approve: '交给自动修复',
  fix_merged: '修复已合入',
  fix_failed: '修复未通过，退回给你',
  fix_explained: '自动修复判断无需改动，暂时放下',
  owner_done: '标记为你已处理',
  reject: '退回重新诊断',
  shelve: '搁置',
  close: '关闭',
  unshelve: '搁置到期',
  reopen: '重新打开',
  switch: '调整开关',
  clear_incident: '清除事件',
  undo: '撤销改动',
  selftest: '重置自检事项',
  checkin_start: '开始一轮',
  checkin_end: '结束一轮',
  fix_list: '领取修复',
  fix_lock: '锁定修复',
  explain_lock: '领取待解释事项',
  wake: '叫醒自动修复',
  wake_answered: '自动修复已应答',
  fix_report: '回报修复',
  ci_failed: '修复的 CI 未通过',
  reports_missing: '修复没有回报',
  passkey_registered: '登记通行密钥',
  passkey_removed: '移除通行密钥',
  passkey_proof: '通行密钥验证',
};

/** What an audit row did: its operation's title, or the event's name. */
export function activityLabel(row: Pick<OpsActivity, 'op' | 'op_title'>): string {
  return row.op_title ?? (Object.hasOwn(EVENTS, row.op) ? (EVENTS[row.op] as string) : row.op);
}

export const PLAN_TYPE: Readonly<Record<OpsPlanOption['type'], string>> = {
  runtime_op: '运行时操作',
  code_change: '改代码',
  owner_only: '只有你能做',
};

/** An option in one line: what it asks for and, for an operation, which one and for how long. */
export function optionLabel(option: OpsPlanOption): string {
  if (option.type !== 'runtime_op') return PLAN_TYPE[option.type];
  const hours = option.params['hours'];
  return `${option.op_title ?? option.op}${hours === undefined ? '' : `（${String(hours)} 小时）`}`;
}

export const RUN_STATE: Readonly<Record<string, string>> = {
  queued: '排队中',
  sent: '已发出',
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
  refused: '被拒绝',
  lost: '结果未知',
  proposed: '已提议',
};

export const VERIFY: Readonly<Record<string, { label: string; tone: Tone }>> = {
  pending: { label: '待验证', tone: 'info' },
  passed: { label: '验证通过', tone: 'ok' },
  failed: { label: '验证未通过', tone: 'danger' },
  run_failed: { label: '运行失败', tone: 'danger' },
};

export type SwitchName = 'agent_mode' | 'mcp_command';

export const SWITCHES: Readonly<
  Record<SwitchName, { title: string; values: readonly { value: string; label: string }[] }>
> = {
  agent_mode: {
    title: 'Agent 模式',
    values: [
      { value: 'off', label: '关闭' },
      { value: 'read_only', label: '只读' },
      { value: 'allow_t1', label: '允许 T1' },
    ],
  },
  mcp_command: {
    title: 'MCP 指挥',
    values: [
      { value: 'off', label: '关闭' },
      { value: 'read_only', label: '只读' },
      { value: 'allow', label: '允许' },
    ],
  },
};

export function switchValueLabel(name: SwitchName, value: string): string {
  return SWITCHES[name].values.find((entry) => entry.value === value)?.label ?? value;
}

/** Who last stored a switch, in one phrase: the owner on Home, a command via the assistant, or one of Home's triggers. */
export function switchOrigin(via: string | null, reason: string | null): string {
  if (reason === 'owner')
    return via === 'home' ? '你在 Home 上调整的' : via === 'ops_owner' ? '你经助理调整的' : '你调整的';
  if (reason !== null && Object.hasOwn(SWITCH_REASON, reason)) return SWITCH_REASON[reason] as string;
  return via !== null && Object.hasOwn(VIA, via) ? VIA[via as keyof typeof VIA] : '运维策略的默认值';
}

/** Why a switch was last stored: the owner, a command via the assistant, or one of Home's triggers. */
export const SWITCH_REASON: Readonly<Record<string, string>> = {
  owner: '你调整的',
  command: '经助理的指令',
  out_of_window: '窗外调用后自动降低',
  cap_exhausted: '用完上限后自动降低',
  forbidden_request: '收到只能在 Home 上做的请求后自动降低',
};

export type IncidentName = 'out_of_window' | 'agent_cap' | 'owner_cap';

export const INCIDENTS: Readonly<Record<IncidentName, { title: string; effect: string }>> = {
  out_of_window: { title: 'Agent 在运维时间窗外调用了 /ops', effect: '清除前 Agent 模式不能调高。' },
  agent_cap: { title: 'Agent 用完了上限', effect: '清除前 Agent 模式不能调高。' },
  owner_cap: { title: '/ops-owner 用完了上限', effect: '清除前 MCP 指挥不能调高。' },
};

/** The reasons the owner closes an item with on Home (worker/src/ops-home.ts CLOSE_REASONS). */
export const CLOSE_REASONS: readonly { readonly reason: 'not_needed' | 'fixed_elsewhere'; readonly label: string }[] = [
  { reason: 'not_needed', label: '不用修' },
  { reason: 'fixed_elsewhere', label: '已在别处修好' },
];

/** The guardrails' and the passkeys' refusal codes (ErrorInfo metadata `code`), as the owner reads them. */
const REFUSALS: Readonly<Record<string, string>> = {
  passkey_required: '这个操作要先用通行密钥验证。',
  proof_unknown: '通行密钥的验证结果无效，请重新验证。',
  proof_expired: '通行密钥的验证已过期（2 分钟），请重新验证。',
  proof_used: '这次通行密钥验证已经用过，请重新验证。',
  purpose_mismatch: '通行密钥验证的不是这个操作，请重新验证。',
  last_passkey: '这是唯一的通行密钥，不能移除：先登记另一个。',
  purpose_closed: '这个操作现在做不了（状态已变化），没有发起通行密钥验证。刷新后再看。',
  item_changed: '事项已经变化，请看最新内容后再决定。',
  item_not_found: '找不到这个事项。',
  plan_changed: '方案已经变化，请看最新方案后再决定。',
  plan_not_found: '找不到这个方案。',
  proposal_open: '提出方案的那一轮还没结束，稍后再批。',
  policy_unavailable: '运维策略未加载，现在不能做这个决定。',
  policy_draft: '运维策略还是草稿，只能批自检事项。',
  invalid_transition: '事项当前的状态不接受这个决定。',
  not_approvable: '这个方案只能由你自己去做，做完点「我已处理」。',
  rule_mismatch: '这个方案不在适用规则允许的范围内。',
  op_unknown: '这个操作不在操作目录里。',
  not_available: '这个操作现在不可用。',
  target_missing: '这个操作找不到要作用的对象。',
  opposite_op: '同一对象最近做过相反的操作，暂时不能再做。',
  pause_in_force: '同一操作正在生效的暂停结束得更晚，不能提前结束；要提前结束请在 Home 撤销它。',
  incident_open: '还有未清除的事件，先清除事件再调高开关。',
  incident_not_found: '这个事件已经清除了。',
  change_not_found: '这个改动已经结束或已撤销。',
  not_yet_available: '这个改动现在还不能撤销，到期会自动恢复。',
  request_conflict: '同一个请求编号被用于另一个操作，请重试。',
  invalid_input: '请求格式不正确。',
  connection_not_allowed: '这个连接不能做这个操作。',
  // What the agent's connection and /ops-owner are refused (事项 › 记录 shows them on the item).
  agent_off: 'Agent 模式是关闭的，Agent 不能做这个操作。',
  agent_read_only: 'Agent 模式是只读的，Agent 不能做这个操作。',
  switch_off: 'MCP 指挥是关闭的，经 /ops-owner 不能做这个操作。',
  switch_read_only: 'MCP 指挥是只读的，经 /ops-owner 不能做这个操作。',
  out_of_window: '不在运维时间窗内。',
  lease_held: '另一轮运维正在进行。',
  slot_used: '这个时段的运维轮次已经用完。',
  lease_invalid: '这一轮的租约无效。',
  lease_expired: '这一轮的租约已过期。',
  lock_invalid: '修复的锁无效，或已被新的领取取代。',
  home_only: '这个操作只能在 Home 上做。',
  security_home_only: '安全类事项只能在 Home 上处理。',
  no_run: '只有批准的运行时操作运行过，才能这样标为已修复。',
  owner_question: '这是要你回答的问题：Agent 只能诊断，不能运行操作或判为无害。',
  attempts_exhausted: '这个事项的自动尝试次数已用完。',
  cap_exhausted: '上限已用完。',
  verify_pending: '运行后 Home 还没有重新读取事项的条件，稍后再验证。',
  token_invalid: '批准凭证无效。',
  token_expired: '批准凭证已过期。',
  token_used: '批准凭证已经用过。',
  not_whitelisted: '这个指令不在允许的范围内。',
  actor_not_allowed: '这一方不能对事项做这个决定。',
  plan_incomplete: '方案不完整。',
  target_mismatch: '方案里的操作的对象与事项不符。',
  op_not_allowed: '方案里的操作不在适用规则允许的范围内。',
  condition_present: '事项的条件仍然存在，还不能验证通过。',
};

/** A refusal's code as text; an unknown code shown as it is. */
export function refusalText(code: string): string {
  return Object.hasOwn(REFUSALS, code) ? (REFUSALS[code] as string) : `操作被拒绝（${code}）`;
}

/** Why a run of the operation queue ended as it did (worker/src/op-queue.ts, state.ts, guardrails/ledger.ts), in short. */
const RUN_CODES: Readonly<Record<string, string>> = {
  daily_cap: '今天的次数已用完',
  not_offered: '没有提供这个操作',
  undone: '已撤销',
  dispatch_expired: '等待太久，没有发出',
  via_refused: '这个来源不能运行它',
  undo_not_offered: '这个操作不能撤销',
  not_found: '应用找不到这次运行',
  no_answer: '应用没有回应',
  poll_exhausted: '多次查询仍没有结果',
  restored: '恢复备份时中断',
  guard_unavailable: '降载不可用',
  override_active: '已有你的手动设置',
  canary_active: '已有金丝雀在运行',
  canary_disabled: '金丝雀已关闭',
  no_capability: '应用不支持操作目录',
  unknown_code: '应用答了无法识别的码',
  unauthorized: '令牌被拒绝',
  // interrupted and internal are not one app's alone, so their words name none: Home's own operations lost to an
  // interrupted call end `interrupted` (worker/src/state-tick.ts), a failed Storage cleanup run `internal`; unauthorized
  // (above) is as generic a code.
  interrupted: '运行中断，不会再执行',
  internal: '内部出错',
  // A backup verification's (backup_verify: Home's own, Tasks', Personal MCP's): its refusals, and the first problem
  // found when it failed
  backup_unconfigured: '没有绑定备份桶',
  backup_missing: '还没有完整备份',
  run_lost: '没有这次运行的记录',
  invalid_argument: '参数无效',
  manifest_missing: '清单缺失',
  manifest_invalid: '清单无效',
  too_many_parts: '分片过多',
  part_missing: '分片缺失',
  sha256_mismatch: 'SHA-256 与清单不符',
  rows_mismatch: '行数与清单不符',
  storage_error: '多次读取备份桶失败',
};

/**
 * A run's code in a few words: the queue's own, a refusal of the guardrails' (without its full stop), an app's call
 * failure, an HTTP status; an unknown code (an app's own) as it is.
 */
export function runCodeLabel(code: string): string {
  if (Object.hasOwn(RUN_CODES, code)) return RUN_CODES[code] as string;
  if (Object.hasOwn(REFUSALS, code)) return (REFUSALS[code] as string).replace(/。$/, '');
  if (Object.hasOwn(APP_ERRORS, code)) return APP_ERRORS[code as keyof typeof APP_ERRORS];
  const http = /^http_(\d{3})$/.exec(code);
  return http ? `HTTP ${http[1] as string}` : code;
}

/** Why the browser's passkey ceremony gave no answer (lib/passkey.ts PasskeyFailure). */
export const PASSKEY_FAILURES: Readonly<Record<PasskeyFailure, string>> = {
  unsupported: '这个浏览器不支持通行密钥。',
  cancelled: '验证已取消或超时。',
  exists: '这个设备的通行密钥已经登记过了。',
  security: '浏览器拒绝了这次验证（地址或域名不符）。',
  aborted: '验证被中断。',
  invalid_answer: '设备返回的结果无法识别。',
  failed: '验证失败，请重试。',
};

export const PASSKEY_LABELS: readonly { readonly label: string; readonly name: string }[] = [
  { label: 'phone', name: '手机' },
  { label: 'tablet', name: '平板' },
  { label: 'laptop', name: '笔记本' },
  { label: 'desktop', name: '台式机' },
  { label: 'security_key', name: '安全密钥' },
  { label: 'other', name: '其他' },
];

export function passkeyLabel(label: string): string {
  return PASSKEY_LABELS.find((entry) => entry.label === label)?.name ?? label;
}

/** What a passkey's proof was for (PasskeyPurpose kind codes); an unknown kind shown as it is. */
const PASSKEY_PURPOSES: Readonly<Record<string, string>> = {
  approve: '批准方案',
  home_op: '在 Home 上运行操作',
  switch: '调高开关',
  clear_incident: '清除事件',
  remove_passkey: '移除通行密钥',
  register_passkey: '登记新的通行密钥',
  quota_plan: '切换用量方案',
  restore_trash: '移回回收站里的文件',
  guard_clear: '解除降载',
  undo: '撤销改动',
  decide: '关闭或搁置事项',
};

export function passkeyPurposeLabel(kind: string): string {
  return Object.hasOwn(PASSKEY_PURPOSES, kind) ? (PASSKEY_PURPOSES[kind] as string) : kind;
}

/** An operation's tier: whether a run needs the owner's approval. */
export const TIER: Readonly<Record<'T1' | 'T2', string>> = {
  T1: 'T1 · 无需批准',
  T2: 'T2 · 需你批准',
};

/** How an operation's run is undone, in words. */
export function undoLabel(undo: string, hours: number | null): string {
  if (undo === 'idempotent') return '重复运行无害';
  if (undo === 'expires') return hours === null ? '到期自动恢复' : `到期自动恢复（最长 ${String(hours)} 小时）`;
  if (undo === 'manual') return '要手动恢复';
  return undo;
}

/** `opsItems/M-17` → `M-17`. */
export function itemIdOf(name: string): string {
  return name.replace(/^opsItems\//, '');
}

/**
 * The failed CronJobs a `workload_job_failed` signal names in its metrics (contracts/fleet-report-v1): `job_<alias>`, or
 * `job_<alias>_<reason>` with the exit code once the observer read why the last run ended.
 */
const JOB_REASONS: Readonly<Record<string, string>> = {
  oom_killed: '超出内存上限被终止',
  deadline_exceeded: '超过运行时限',
  evicted: '被节点驱逐',
  error: '出错退出',
};
const FAILED_JOB = /^job_(.+?)(?:_(oom_killed|deadline_exceeded|evicted|error))?$/;

export interface FailedJob {
  readonly metric: string;
  /** The job's name on the cluster: its alias with hyphens again. */
  readonly name: string;
  /** Why its last run ended, with the exit code; null when the report did not say. */
  readonly why: string | null;
}

export function failedJobs(code: string, metrics: Readonly<Record<string, number>>): FailedJob[] {
  if (code !== 'workload_job_failed') return [];
  return Object.entries(metrics).flatMap(([metric, value]) => {
    const [, alias, reason] = FAILED_JOB.exec(metric) ?? [];
    if (alias === undefined) return [];
    const why = reason === undefined ? null : `${JOB_REASONS[reason] ?? reason}（退出码 ${String(value)}）`;
    return [{ metric, name: alias.replaceAll('_', '-'), why }];
  });
}

/** The Model Router's callers that are no application of their own (its budget.json), by the names its pages use. */
const CALLERS: Readonly<Record<string, string>> = {
  'private-jobs': '私有批量任务',
  'private-app': '私有应用',
  console: '模型页面的试运行',
};

export interface NamedMetric {
  readonly metric: string;
  readonly label: string;
  readonly value: string;
}

/**
 * The metrics whose names say something themselves: `reason_<code>` of the failed jobs, by their own records
 * (contracts/fleet-report-v1), and `caller_<caller>` of the callers at their monthly cap, with the percentage of it that
 * they used (contracts/ops-v1). `nameOf` names an application.
 */
export function namedMetrics(
  code: string,
  metrics: Readonly<Record<string, number>>,
  nameOf: (app: string) => string,
): NamedMetric[] {
  return Object.entries(metrics).flatMap(([metric, value]): NamedMetric[] => {
    if (code === 'workload_job_failed' && metric.startsWith('reason_')) {
      const jobs = value > 1 ? `，${String(value)} 个任务` : '';
      return [{ metric, label: '任务记下的原因', value: `${reasonText(metric.slice('reason_'.length))}${jobs}` }];
    }
    if (code === 'caller_spend_limit' && metric.startsWith('caller_')) {
      const caller = metric.slice('caller_'.length).replaceAll('_', '-');
      const name = Object.hasOwn(CALLERS, caller) ? (CALLERS[caller] as string) : nameOf(caller);
      return [{ metric, label: '到了上限的调用方', value: `${name}：用了上限的 ${String(value)}%` }];
    }
    return [];
  });
}
