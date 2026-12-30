/**
 * The incident inbox's closed codes in Chinese (worker/src/ops-home.ts, guardrails/gate.ts): the inbox's events and who
 * does them, runs and whether they helped, the switches, and every refusal the guardrails or a passkey answer. A code not listed here is shown as it is, never guessed.
 */
import type { OpsActivity } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { reasonText } from './jobs';
import { APP_ERRORS, type Tone } from './labels';
import { providerName } from './overview';
import type { PasskeyFailure } from './passkey';

/** Who started an operation: Home by itself, the owner through the assistant, or the owner here. */
export const VIA: Readonly<Record<OpsActivity['via'], string>> = {
  ops: 'Home 自动',
  ops_owner: '你（经助理）',
  home: '你',
};

type Who = 'home' | 'claude' | 'owner';

/** The inbox's events by who does them (worker/src/items/machine.ts); an operation is named by its app's title instead. */
const EVENTS: Readonly<Record<string, { readonly who: Who; readonly label: string }>> = {
  run_op: { who: 'home', label: '开始重试' },
  op_done: { who: 'home', label: '重试做完了' },
  op_failed: { who: 'home', label: '重试没有成功' },
  run_result: { who: 'home', label: '运行结束' },
  lapsed: { who: 'home', label: 'Claude 没有回音，重新排队' },
  verify_failed: { who: 'home', label: '没有用，重新处理' },
  recovered: { who: 'home', label: '已经恢复，关掉了' },
  reopen: { who: 'home', label: '又出现了' },
  unshelve: { who: 'home', label: '放着的时间到了' },
  dropped: { who: 'home', label: '它会自己好，不再跟' },
  take: { who: 'claude', label: '开始修' },
  fix_merged: { who: 'claude', label: '改动已合入' },
  fix_explained: { who: 'claude', label: '看过，不用改' },
  fix_failed: { who: 'claude', label: '没有修好' },
  fix_report: { who: 'claude', label: '回报结果' },
  fix_scope_violation: { who: 'claude', label: '改动超出了范围' },
  ask: { who: 'claude', label: '来问你' },
  owner_done: { who: 'owner', label: '说做完了' },
  owner_question: { who: 'owner', label: '问了这件事' },
  answer: { who: 'owner', label: '回答了问题' },
  note: { who: 'owner', label: '留了一句话' },
  shelve: { who: 'owner', label: '先放着' },
  close: { who: 'owner', label: '关掉' },
  passkey_proof: { who: 'owner', label: '用通行密钥验证' },
};

type Did = Pick<OpsActivity, 'op' | 'op_title'>;

const eventOf = (op: string) => (Object.hasOwn(EVENTS, op) ? EVENTS[op] : undefined);

/** What an audit row did: its operation's title, or the event's name. */
export const activityLabel = (row: Did): string => row.op_title ?? eventOf(row.op)?.label ?? `其他记录（${row.op}）`;

/** Who did it. An event says so by itself: Home writes its own through the same connections. */
export function activityWho(row: Did & Pick<OpsActivity, 'via'>): string {
  const who = row.op_title === null ? eventOf(row.op)?.who : undefined;
  if (who === 'claude') return 'Claude';
  if (who === 'home') return 'Home';
  return row.via === 'ops' ? 'Home' : VIA[row.via];
}

/** How an audit row ended when its name does not say it; null when it does. */
export function activityResult(result: string): string | null {
  if (result === 'ok' || result === 'violation') return null;
  return Object.hasOwn(RUN_STATE, result) ? (RUN_STATE[result] as string) : runCodeLabel(result);
}

export const RUN_STATE: Readonly<Record<string, string>> = {
  queued: '排队中',
  sent: '已发出',
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
  refused: '被拒绝',
  lost: '结果未知',
};

/** Whether a run helped: the error went away after it. */
export const VERIFY: Readonly<Record<string, { label: string; tone: Tone }>> = {
  pending: { label: '还看不出有没有用', tone: 'info' },
  passed: { label: '有用，错误没有了', tone: 'ok' },
  failed: { label: '没有用，错误还在', tone: 'danger' },
  run_failed: { label: '没有运行成功', tone: 'danger' },
};

export type SwitchName = 'agent_mode' | 'mcp_command';

export const SWITCHES: Readonly<
  Record<SwitchName, { title: string; values: readonly { value: string; label: string }[] }>
> = {
  agent_mode: {
    title: '自动修复',
    values: [
      { value: 'off', label: '关闭' },
      { value: 'read_only', label: '只看不动' },
      { value: 'allow_t1', label: '允许' },
    ],
  },
  mcp_command: {
    title: '经助理指挥',
    values: [
      { value: 'off', label: '关闭' },
      { value: 'read_only', label: '只看不动' },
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
  return via !== null && Object.hasOwn(VIA, via) ? VIA[via as keyof typeof VIA] : '运维规则的默认值';
}

/** Why a switch was last stored: the owner, a command via the assistant, or one of Home's triggers. */
export const SWITCH_REASON: Readonly<Record<string, string>> = {
  owner: '你调整的',
  command: '经助理的指令',
  forbidden_request: '收到只能在 Home 上做的请求后自动降低',
};

/** The reasons the owner closes an item with on Home (worker/src/ops-home.ts CLOSE_REASONS). */
export const CLOSE_REASONS: readonly { readonly reason: 'not_needed' | 'fixed_elsewhere'; readonly label: string }[] = [
  { reason: 'not_needed', label: '不用修' },
  { reason: 'fixed_elsewhere', label: '已在别处修好' },
];

/**
 * The owner's words as Home takes them: one kind of space, and none of the characters that cannot be seen (an emoji's
 * joiners, a full-width space). Null when nothing to read is left.
 */
export function plainNote(text: string): string | null {
  const plain = text
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]|\u2800/g, ' ')
    .replace(/[^\P{C}\n]|\p{Default_Ignorable_Code_Point}/gu, '')
    .trim();
  return /[\p{L}\p{N}]/u.test(plain) ? plain : null;
}

/** Why an item ended or was put aside, as the worker keeps it (items/machine.ts). */
const REASONS: Readonly<Record<string, string>> = {
  recovered: '错误自己没有了',
  heals_itself: '它会自己好，不用跟',
  not_needed: '不用修',
  fixed_elsewhere: '已在别处修好',
  dev_change: '自己开发时的改动引起的',
  handed_off: '交给了别处处理',
  transient: '偶然一次，不用管',
  expected: '本来就会这样',
};

export const reasonLabel = (reason: string): string =>
  Object.hasOwn(REASONS, reason) ? (REASONS[reason] as string) : reason;

/** The guardrails' and the passkeys' refusal codes (ErrorInfo metadata `code`), as the owner reads them. */
const REFUSALS: Readonly<Record<string, string>> = {
  passkey_required: '这个操作要先用通行密钥验证。',
  proof_unknown: '通行密钥的验证结果无效，请重新验证。',
  proof_expired: '通行密钥的验证已过期（2 分钟），请重新验证。',
  proof_used: '这次通行密钥验证已经用过，请重新验证。',
  purpose_mismatch: '通行密钥验证的不是这个操作，请重新验证。',
  last_passkey: '这是唯一的通行密钥，不能移除：先登记另一个。',
  purpose_closed: '这个操作现在做不了（状态已变化），没有发起通行密钥验证。刷新后再看。',
  item_changed: '这件事已经变化，请看最新内容后再决定。',
  item_not_found: '找不到这件事。',
  policy_unavailable: '运维规则没有加载，现在不能做这个决定。',
  invalid_transition: '它现在的状态不接受这个决定。',
  op_unknown: '这个操作不在操作目录里。',
  not_available: '这个操作现在不可用。',
  target_missing: '这个操作找不到要作用的对象。',
  opposite_op: '同一对象最近做过相反的操作，暂时不能再做。',
  pause_in_force: '同一操作正在生效的暂停结束得更晚，不能提前结束；暂停会在原定时间自动恢复。',
  not_yet_available: '这个应用现在还没有提供这个操作。',
  request_conflict: '同一个请求编号被用于另一个操作，请重试。',
  invalid_input: '请求格式不正确。',
  connection_not_allowed: '这个连接不能做这个操作。',
  // What the repair run and the assistant are refused (an item's 经过 shows it).
  agent_off: '自动修复是关闭的，现在不能做这个操作。',
  agent_read_only: '自动修复现在只看不动，不能做这个操作。',
  switch_off: '经助理指挥是关闭的，助理不能做这个操作。',
  switch_read_only: '经助理指挥现在只看不动，助理不能做这个操作。',
  lock_invalid: '这次修复已经过期，或已被新的一次取代。',
  home_only: '这个操作只能在 Home 上做。',
  cap_exhausted: '今天的次数已经用完。',
  not_whitelisted: '这个指令不在允许的范围内。',
  actor_not_allowed: '这个决定不归这一方来做。',
  not_asked: '现在没有等你回答的问题。',
  condition_present: '错误还在，不能算修好。',
};

/** A refusal's code as text; an unknown code shown as it is. */
export function refusalText(code: string): string {
  return Object.hasOwn(REFUSALS, code) ? (REFUSALS[code] as string) : `操作被拒绝（${code}）`;
}

/** Why a run of the operation queue ended as it did (worker/src/op-queue.ts, state.ts, guardrails/ledger.ts), in short. */
const RUN_CODES: Readonly<Record<string, string>> = {
  daily_cap: '今天的次数已用完',
  not_offered: '没有提供这个操作',
  dispatch_expired: '等待太久，没有发出',
  via_refused: '这个来源不能运行它',
  not_found: '应用找不到这次运行',
  no_answer: '应用没有回应',
  poll_exhausted: '多次查询仍没有结果',
  restored: '恢复备份时中断',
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
  switch: '调高开关',
  remove_passkey: '移除通行密钥',
  register_passkey: '登记新的通行密钥',
  restore_trash: '移回回收站里的文件',
  decide: '对一件事做决定',
};

export function passkeyPurposeLabel(kind: string): string {
  return Object.hasOwn(PASSKEY_PURPOSES, kind) ? (PASSKEY_PURPOSES[kind] as string) : kind;
}

/** What it was for exactly: the decision or the switch's value; an app or a change as it is named. */
const PASSKEY_TARGETS: Readonly<Record<string, string>> = {
  yes: '可以',
  close: '关掉',
  shelve: '先放着',
  allow: '允许',
  allow_t1: '允许',
};

export const passkeyTargetLabel = (target: string): string =>
  Object.hasOwn(PASSKEY_TARGETS, target) ? (PASSKEY_TARGETS[target] as string) : target;

/** Who runs an operation (its tier). */
export const TIER: Readonly<Record<'T1' | 'T2', string>> = {
  T1: 'Home 可以自己运行',
  T2: '要你来运行',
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

/** What the Model Router says of one caller, by the signal and its metric's first word: the label, and what its percentage is. */
const CALLER_METRICS: Readonly<Record<string, readonly [label: string, percent: string]>> = {
  'caller_spend_limit/caller': ['到了上限的调用方', '用了上限的'],
  'budget_premise_broken/call': ['单次调用超过上限的', '最贵的一次超出'],
  'budget_premise_broken/batch': ['批量超过预留的', '最贵的一次超出'],
};

/**
 * The metrics whose names say something themselves: `reason_<code>` of the failed jobs, by their own records
 * (contracts/fleet-report-v1), and `caller_<caller>` of the callers at their monthly cap, with the percentage of it that
 * they used, or `call_<caller>` and `batch_<caller>` of those over a premise of the budget, with the percentage they were
 * over (contracts/ops-v1), and `provider_<provider>` of the model calls without a known end. `nameOf` names an
 * application.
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
    const [, kind = '', id = ''] = /^([a-z]+)_(.+)$/.exec(metric) ?? [];
    const known = CALLER_METRICS[`${code}/${kind}`];
    if (known !== undefined) {
      const caller = id.replaceAll('_', '-');
      const name = Object.hasOwn(CALLERS, caller) ? (CALLERS[caller] as string) : nameOf(caller);
      return [{ metric, label: known[0], value: `${name}：${known[1]} ${String(value)}%` }];
    }
    if (code === 'model_execution_unknown' && metric.startsWith('provider_')) {
      const provider = metric.slice('provider_'.length);
      const name = provider === 'unknown' ? '不认识的模型' : providerName(provider);
      return [{ metric, label: '没有结果的调用', value: `${name}：${String(value)} 次` }];
    }
    return [];
  });
}
