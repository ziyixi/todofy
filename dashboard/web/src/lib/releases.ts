/**
 * 发布's words and derivations (docs/design.md "Home's pages", §4.4): a unit's name and state, how it compares with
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

export type StepState = 'done' | 'running' | 'failed' | 'waiting';

export interface Step {
  readonly title: string;
  readonly label: string;
  readonly detail: string;
  readonly state: StepState;
}

function testStep(view: ReleasesView): Step {
  if (view.ci_pending !== null)
    return { title: '测试', label: 'CI 正在跑', detail: '分支 CI 与 main 的剩余检查', state: 'running' };
  if (view.ci === null) return { title: '测试', label: '没有记录', detail: '账本还没有 CI 运行', state: 'waiting' };
  return view.ci.conclusion === 'success'
    ? { title: '测试', label: 'CI 通过', detail: 'CI gate', state: 'done' }
    : { title: '测试', label: 'CI 没有通过', detail: '修复运行会接手', state: 'failed' };
}

function releaseStep(view: ReleasesView): Step {
  const desired = view.desired ?? null;
  if (desired !== null) {
    const stuck = view.units.some((unit) => unit.state === 'stuck');
    const converged = desired.converged === desired.units;
    return {
      title: '发布',
      label: `${String(desired.converged)} / ${String(desired.units)} 已收敛`,
      detail: desired.controller ? 'Deploy 按期望状态发布，落后就重试' : 'Deploy 控制器关着，只记期望',
      state: stuck ? 'failed' : converged ? 'done' : desired.controller ? 'running' : 'waiting',
    };
  }
  const ci = view.ci;
  if (view.ci_pending !== null || ci === null)
    return { title: '发布', label: '等测试', detail: '受影响的应用', state: 'waiting' };
  if (ci.selected === 0) return { title: '发布', label: '没有要发布的', detail: '这次没改到任何应用', state: 'done' };
  return {
    title: '发布',
    label: `${String(ci.released)} / ${String(ci.selected)} 已发布`,
    detail: '发布后当场核验',
    state: ci.released === ci.selected ? 'done' : 'failed',
  };
}

function reconcileStep(view: ReleasesView): Step {
  const head = view.ci_pending?.source ?? view.ci?.source ?? null;
  const reconcile = view.infra.reconcile;
  if (head === null || reconcile === null || reconcile.source !== head)
    return { title: '对账', label: '等发布完成', detail: 'VPS、资源登记、漂移', state: 'waiting' };
  const state = INFRA_STATE[view.infra.state];
  return {
    title: '对账',
    label: state.label,
    detail: 'VPS、资源登记、漂移',
    state: view.infra.state === 'in_sync' ? 'done' : view.infra.state === 'drift' ? 'failed' : 'waiting',
  };
}

/** The newest commit's way: main, CI, the releases, the reconcile, the ledger. */
export function pipeline(view: ReleasesView): Step[] {
  const head = view.ci_pending?.source ?? view.ci?.source ?? null;
  const desired = view.desired?.source ?? null;
  return [
    {
      title: '代码',
      label: head === null ? '还没有记录' : `main ${shortSha(head)}`,
      detail: desired === null ? '期望状态' : `期望状态取到 ${shortSha(desired)}`,
      state: head === null ? 'waiting' : 'done',
    },
    testStep(view),
    releaseStep(view),
    reconcileStep(view),
    {
      title: '记账',
      label: 'deploy-state',
      detail: '写下实际在跑的',
      state: view.ledger.status === 'ok' ? 'done' : 'waiting',
    },
  ];
}

export interface Change {
  readonly key: string;
  readonly at: string;
  readonly text: string;
  readonly tone: Tone;
}

/** The newest changes by time: releases (units verified in one run together), the reconcile and the applies. */
export function changes(reg: Reg, view: ReleasesView, limit = 8): Change[] {
  const groups = new Map<string, { at: string; units: string[]; source: string }>();
  for (const unit of view.units) {
    if (unit.verified_at === null || unit.source === null) continue;
    const key = `${unit.run_id ?? unit.verified_at}:${unit.source}`;
    const group = groups.get(key) ?? { at: unit.verified_at, units: [], source: unit.source };
    group.units.push(unitName(reg, unit.unit));
    if (unit.verified_at > group.at) group.at = unit.verified_at;
    groups.set(key, group);
  }
  const listed: Change[] = [...groups.entries()].map(([key, group]) => {
    const names =
      group.units.length > 3
        ? `${group.units.slice(0, 3).join('、')} 等 ${String(group.units.length)} 个`
        : group.units.join('、');
    return { key, at: group.at, text: `${names}发布到 ${shortSha(group.source)}`, tone: 'ok' };
  });
  const { reconcile, infra_apply: manual, infra_auto_apply: auto } = view.infra;
  if (reconcile?.finished_at)
    listed.push({
      key: 'reconcile',
      at: reconcile.finished_at,
      text: `对账：基础设施${INFRA_STATE[view.infra.state].label}`,
      tone: INFRA_STATE[view.infra.state].tone,
    });
  if (auto?.finished_at)
    listed.push({
      key: 'auto',
      at: auto.finished_at,
      text: auto.conclusion === 'success' ? '自动应用了基础设施的变化' : '基础设施自动应用没有成功',
      tone: auto.conclusion === 'success' ? 'ok' : 'warn',
    });
  if (manual?.finished_at)
    listed.push({ key: 'manual', at: manual.finished_at, text: 'Infra apply 应用了基础设施的变化', tone: 'ok' });
  return listed.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, limit);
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
