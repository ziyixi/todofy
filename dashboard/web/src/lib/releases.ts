/**
 * 发布's words and derivations (docs/design.md "Releases"): a unit's name and state, how it compares with
 * main, the newest commit's way from main to the ledger, and the newest changes by time. Read-only: nothing here asks
 * the owner for anything.
 */
import type {
  CiRun,
  InfraState,
  LedgerRead,
  PrivateWorkflowStatus,
  ReleasesView,
  RunConclusion,
  UnitRelease,
} from '@ziyixi/proto/dashboard/ui/v1/releases_view_wire';
import type { State, Step } from '@ziyixi/ui-charts';
import type { Tone } from './labels';
import { entryOf, type Reg } from './registry';
import { httpsUrl } from './url';

export const UNIT_STATE: Readonly<Record<UnitRelease['state'], { readonly label: string; readonly tone: Tone }>> = {
  in_sync: { label: '一致', tone: 'ok' },
  converging: { label: '收敛中', tone: 'info' },
  stuck: { label: '卡住', tone: 'warn' },
  unknown: { label: '未核验', tone: 'neutral' },
};

export const KIND_LABEL: Readonly<Record<UnitRelease['kind'], string>> = {
  worker: 'Worker',
  vps: 'VPS',
  website: '静态站',
  private: '私有通道',
  unknown: '',
};

export const PRIVATE_WORKFLOW_STATE: Readonly<
  Record<PrivateWorkflowStatus['state'], { readonly label: string; readonly tone: Tone }>
> = {
  ok: { label: '正常', tone: 'ok' },
  failed: { label: '失败', tone: 'warn' },
  overdue: { label: '超时未跑', tone: 'warn' },
  disabled: { label: '已停用', tone: 'warn' },
  unknown: { label: '尚无记录', tone: 'neutral' },
};

const DEFER_REASON: Readonly<Record<string, string>> = {
  hold: '手动冻结',
  quiet_window: '周更静默窗口内暂缓',
  freeze_queued: '冻结排队中暂缓',
  freezing: '数据冻结中暂缓',
  awaiting_archive: '等待归档确认暂缓',
  training: '周更训练中暂缓',
  tpu_wait: '训练等待算力暂缓',
  evaluating: '模型评估中暂缓',
  rebalancing: '仓位重平衡中暂缓',
  busy: '通道忙碌暂缓',
};

const ACTION_REASON: Readonly<Record<string, string>> = {
  changed: '闭包变更',
  drifted: '漂移修复',
  initial: '首次收敛',
  unchanged: '无变化',
  hold: '手动冻结',
  quiet_window: '静默窗口',
};

/** Whether a unit is intentionally held or deferred in a window (not stuck and not actively converging). */
export function isDeferred(unit: UnitRelease): boolean {
  return unit.defer_reason !== undefined && unit.defer_reason !== '';
}

function durationText(seconds: number): string {
  if (seconds < 60) return `${String(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem === 0 ? `${String(mins)}m` : `${String(mins)}m${String(rem)}s`;
}

/** Optional timing and trigger attribution suffix from the latest private convergence. */
export function attributionText(unit: UnitRelease): string | null {
  const parts: string[] = [];
  if (unit.last_action === 'released' && unit.last_duration_seconds !== undefined) {
    parts.push(`耗时 ${durationText(unit.last_duration_seconds)}`);
  } else if (unit.last_action === 'skipped') {
    parts.push('上次跳过');
  }
  if (unit.last_reason !== undefined && unit.last_action !== 'deferred' && unit.last_action !== 'held') {
    const label = ACTION_REASON[unit.last_reason] ?? unit.last_reason;
    parts.push(label);
  }
  return parts.length === 0 ? null : parts.join(' · ');
}

export const INFRA_STATE: Readonly<Record<InfraState['state'], { readonly label: string; readonly tone: Tone }>> = {
  in_sync: { label: '和代码一致', tone: 'ok' },
  drift: { label: '和代码不一致', tone: 'warn' },
  no_verdict: { label: '上次对账没有结论', tone: 'neutral' },
  unknown: { label: '还没有对账记录', tone: 'neutral' },
};

/** What the page says above everything while Home's read of the ledger is not plain; null when it is. */
export const LEDGER_NOTE: Readonly<
  Record<LedgerRead['status'], { readonly text: string; readonly tone: Tone } | null>
> = {
  ok: null,
  reading: { text: '账本有更新，Home 正在逐个读取，下面有一部分还是上一版。', tone: 'info' },
  unavailable: { text: 'Home 最近读不到账本，下面可能落后。', tone: 'warn' },
  missing: { text: 'deploy-state 分支还不存在：Deploy state 工作流第一次在 main 上跑完后才有。', tone: 'neutral' },
  not_configured: { text: 'Home 没有 GitHub 令牌，读不到账本。', tone: 'neutral' },
};

/** The registry entry a unit is released as, where its directory is named otherwise. */
const UNIT_ENTRY: Readonly<Record<string, string>> = { dashboard: 'home', platform: 'platform-runtime' };
/** Units the registry has no entry of. */
const UNIT_NAME: Readonly<Record<string, string>> = {
  platform: 'Newsletter 与平台',
  private: '私有应用',
  'newsletter-console': 'Newsletter 控制台',
  'website-relay': '网站同步',
};

/** The registry entry of a unit, if it has one. */
export function unitEntry(reg: Reg, unit: string): string | null {
  const id = UNIT_ENTRY[unit] ?? unit;
  return entryOf(reg, id) === undefined ? null : id;
}

export function unitName(reg: Reg, unit: string): string {
  if (Object.hasOwn(UNIT_NAME, unit)) return UNIT_NAME[unit] as string;
  return entryOf(reg, UNIT_ENTRY[unit] ?? unit)?.name ?? unit;
}

export const shortSha = (sha: string): string => sha.slice(0, 7);
/** A commit's or a run's page under the repository's address (the view's own; only an https address links). */
export const commitUrl = (repository: string, sha: string): string | null => httpsUrl(`${repository}/commit/${sha}`);
export const runUrl = (repository: string, id: string): string | null => httpsUrl(`${repository}/actions/runs/${id}`);

const FAILED: ReadonlySet<RunConclusion> = new Set<RunConclusion>(['failure', 'timed_out', 'cancelled']);

function deferredCompareText(unit: UnitRelease, desired: string | null): string {
  const base = DEFER_REASON[unit.defer_reason ?? ''] ?? '窗口内暂缓';
  return desired !== null && desired !== unit.source ? `${base}（期望 ${shortSha(desired)}）` : base;
}

function pendingCompareText(unit: UnitRelease, ci: CiRun | null, desired: string | null): string | null {
  const pending = unit.unverified;
  if (unit.state === 'stuck') {
    if (ci !== null && unit.deploy_job !== null && FAILED.has(unit.deploy_job))
      return `main ${shortSha(ci.source)} 的发布没有成功`;
    return pending === null ? '最新的发布没有成功' : `新版本 ${shortSha(pending.source)} 核验失败`;
  }
  if (unit.state === 'converging') {
    if (pending?.state === 'in_progress') return `新版本 ${shortSha(pending.source)} 正在发布`;
    if (desired !== null && desired !== unit.source) return `期望 ${shortSha(desired)}，Deploy 正在发布`;
    return ci === null ? '新版本已发布，等账本更新' : `${shortSha(ci.source)} 已发布，等账本更新`;
  }
  return null;
}

/**
 * How a unit compares with what it is asked to run, in one line: the desired state's commit (Deploy releases toward
 * it), or, in a ledger without one, main's newest decided CI run.
 */
export function compareText(unit: UnitRelease, ci: CiRun | null): string {
  const desired = unit.desired ?? null;
  if (isDeferred(unit)) return deferredCompareText(unit, desired);
  const pending = pendingCompareText(unit, ci, desired);
  if (pending !== null) return pending;
  if (unit.state === 'unknown') return '账本里没有核验过的发布';
  if (desired !== null) return desired === unit.source ? '和期望一样' : '比期望的提交更新';
  if (ci === null || unit.source === ci.source) return '和 main 一样';
  return 'main 后来的提交没有改到它';
}

const waiting = (name: string, text: string): Step => ({ name, text, state: 'idle' });

function checkStep(view: ReleasesView): Step {
  if (view.ci_pending !== null) return waiting('检查', '正在跑');
  if (view.ci === null) return waiting('检查', '没有记录');
  return view.ci.conclusion === 'success'
    ? { name: '检查', text: '全部通过', state: 'ok' }
    : { name: '检查', text: '没有通过，修复运行会接手', state: 'danger' };
}

function releaseStep(view: ReleasesView): Step {
  const desired = view.desired ?? null;
  if (desired !== null) {
    const text = `${String(desired.converged)} / ${String(desired.units)} 到位`;
    if (view.units.some((unit) => unit.state === 'stuck')) return { name: '发布', text, state: 'danger' };
    if (desired.converged === desired.units) return { name: '发布', text, state: 'ok' };
    return waiting('发布', desired.controller ? `${text}，正在发布` : `${text}，发布关着`);
  }
  const ci = view.ci;
  if (view.ci_pending !== null || ci === null) return waiting('发布', '等检查');
  if (ci.selected === 0) return { name: '发布', text: '这次没有要发布的', state: 'ok' };
  return {
    name: '发布',
    text: `${String(ci.released)} / ${String(ci.selected)} 已发布`,
    state: ci.released === ci.selected ? 'ok' : 'danger',
  };
}

function reconcileStep(view: ReleasesView): Step {
  const head = view.ci_pending?.source ?? view.ci?.source ?? null;
  const reconcile = view.infra.reconcile;
  if (head === null || reconcile === null || reconcile.source !== head) return waiting('核对', '等发布完成');
  const { state } = view.infra;
  const stands: State = state === 'in_sync' ? 'ok' : state === 'drift' ? 'warn' : 'unknown';
  return { name: '核对', text: `云资源${INFRA_STATE[state].label}`, state: stands };
}

/** The newest commit's way: its merge, the checks, the releases, the comparison with the cloud, the ledger. */
export function pipeline(view: ReleasesView): Step[] {
  const head = view.ci_pending?.source ?? view.ci?.source ?? null;
  const repository = view.ledger.repository_url;
  const href = head === null || repository === null ? null : commitUrl(repository, head);
  const merged: Step =
    head === null ? waiting('合并', '还没有记录') : { name: '合并', text: `main ${shortSha(head)}`, state: 'ok' };
  return [
    { ...merged, ...(href === null ? {} : { href }) },
    checkStep(view),
    releaseStep(view),
    reconcileStep(view),
    view.ledger.status === 'ok'
      ? { name: '记账', text: '记下实际在跑的', state: 'ok' }
      : waiting('记账', '等下一次读取'),
  ];
}

/** The counts of 发布's summary. */
export function counts(view: ReleasesView): Readonly<Record<UnitRelease['state'] | 'deferred', number>> {
  const counted = { in_sync: 0, converging: 0, stuck: 0, unknown: 0, deferred: 0 };
  for (const unit of view.units) {
    if (isDeferred(unit)) counted.deferred += 1;
    else counted[unit.state] += 1;
  }
  return counted;
}
