/** Owner-requested priority batches, with progress from the existing service status. */
import {
  ClassificationProvider,
  Mode,
  ServiceStatus_AuthState,
  UnreadClassification_State,
  type ServiceStatus,
} from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { api, errorMessage, newRequestId, withRetry } from '../api.ts';
import type { ViewContext } from '../app.ts';
import { card, el, fill, kitButton } from '@ziyixi/ui-dom';
import { classificationProvider, classificationProviderName, classifierErrorMessage, ms, when } from '../format.ts';
import { nextBatchLine } from './classifier.ts';

const PROGRESS_REFRESH_MS = 30_000;
const MODEL_CONFIG_ERRORS = new Set([
  'claude_not_configured',
  'claude_auth',
  'claude_not_allowed',
  'claude_401',
  'claude_403',
  'codex_not_configured',
  'codex_auth',
  'codex_not_allowed',
  'codex_http_401',
  'codex_http_403',
]);

type Batch = NonNullable<ServiceStatus['unreadClassification']>;

/** The selected provider's last error and next batch; with Claude, the legacy budget's when no classifier is reported. */
function modelFacts(status: ServiceStatus | null) {
  const provider = classificationProvider(status?.classifier?.provider);
  const claude = provider === ClassificationProvider.CLAUDE;
  const modelError = status?.classifier?.lastErrorCode ?? (claude ? (status?.claudeBudget?.lastErrorCode ?? '') : '');
  const nextBatch = status?.classifier?.nextBatchTime ?? (claude ? status?.claudeBudget?.nextBatchTime : undefined);
  return { provider, claude, modelError, nextBatch };
}

type ModelFacts = ReturnType<typeof modelFacts>;

/** A running batch held by the model's budget or configuration. */
function budgetHold(status: ServiceStatus, { provider, claude, modelError }: ModelFacts): string | null {
  const budget = status.claudeBudget;
  if (claude && budget?.providerLimitReached === true) return 'Anthropic 工作区已达到消费上限，等待额度恢复后继续。';
  if (claude && budget !== undefined && budget.limitUsd > 0 && budget.spentUsd >= budget.limitUsd)
    return '本月模型预算已用完，等待下个月继续。';
  if (status.classifier?.configured === false)
    return `${classificationProviderName(provider)} 尚未配置，等待配置完成后继续。`;
  if (MODEL_CONFIG_ERRORS.has(modelError)) return `最近一次模型请求：${classifierErrorMessage(provider, modelError)}。`;
  return null;
}

/** A running batch held by Gmail's daily writes, missing usage, the last model error or deferred mails. */
function laterHold(status: ServiceStatus, batch: Batch | undefined, facts: ModelFacts): string | null {
  const { provider, claude, modelError } = facts;
  if (status.gmailWriteResumeTime !== undefined)
    return `已达本应用今日 Gmail 写入上限，等待 ${when(status.gmailWriteResumeTime)}（本地时间）继续。每日额度于 UTC 00:00 重置。`;
  if (claude && status.claudeBudget === undefined) return 'Claude 用量未提供，请刷新进度或等待服务更新。';
  if (modelError !== '') return `最近一次模型请求：${classifierErrorMessage(provider, modelError)}。`;
  if ((batch?.deferredCount ?? 0) > 0) return '部分邮件暂缓，等待下一批或后台继续处理。';
  return null;
}

/** Why the batch waits (the first reason that applies), or null. */
function holdReason(
  status: ServiceStatus | null,
  batch: Batch | undefined,
  running: boolean,
  facts: ModelFacts,
): string | null {
  if (status === null) return '状态读取失败，请刷新进度后再开始。';
  if (!running) return null;
  if (status.effectiveMode !== Mode.LIVE) return '等待切到正式模式后继续整理。当前模式保持不变。';
  if (status.authState !== ServiceStatus_AuthState.OK || !status.writeScope)
    return '等待 Gmail 写入授权恢复后继续整理。';
  return budgetHold(status, facts) ?? laterHold(status, batch, facts);
}

/** The batch's state and counts (only a recheck batch of an older release has unchanged results). */
function batchLines(batch: Batch | undefined): HTMLElement[] {
  if (batch === undefined) return [el('p', { class: 'hint' }, '尚未开始整理。')];
  let state = '后台分批整理中。';
  if (batch.state === UnreadClassification_State.SCANNING)
    state = `正在收集本轮邮件，已找到 ${String(batch.totalCount)} 封；总数尚未确定。`;
  else if (batch.state === UnreadClassification_State.COMPLETED) state = '本轮整理已结束。';
  else if (batch.state === UnreadClassification_State.STOPPED) state = '本轮整理已停止，已改过的标签保留。';
  return [
    el('p', { class: 'hint' }, state),
    el(
      'p',
      { class: 'hint' },
      `总数 ${String(batch.totalCount)} · 待处理 ${String(batch.pendingCount)} · 已改标 ${String(batch.appliedCount)} · ${batch.unchangedCount > 0 ? `重判未变 ${String(batch.unchangedCount)} · ` : ''}跳过 ${String(batch.skippedCount)} · 失败 ${String(batch.failedCount)} · 暂缓 ${String(batch.deferredCount)}`,
    ),
  ];
}

function cardSection(progress: HTMLElement, feedback: HTMLElement, actions: HTMLElement[]): HTMLElement {
  const section = card(
    '批量分级',
    '',
    el(
      'p',
      { class: 'hint' },
      '整理当前未读邮件，包括已归档邮件，排除垃圾邮件和回收站；已有 P1–P4 标签的邮件会跳过。P1 留在收件箱，P2–P4 归档；保留邮件、未读状态、星标和其他标签。',
    ),
    el(
      'p',
      { class: 'hint' },
      '确认后排队，在所选分类引擎的可用额度和 Gmail 写入额度内分批处理。点击停止后，正在处理的这一组会先完成，之后不再重试本轮改标。已改标只统计 Gmail 已确认的修改。',
    ),
    progress,
    feedback,
    el('div', { class: 'actions' }, ...actions),
  );
  section.classList.add('unread-classification');
  section.setAttribute('aria-label', '批量分级');
  return section;
}

/** A preview reads no content. Navigation or an empty result ends the action before it can start work. */
async function confirmStart(ctx: ViewContext, feedback: HTMLElement, present: () => boolean): Promise<boolean> {
  const preview = await api.previewUnreadClassification({ name: 'unreadClassification' });
  if (!present()) return false;
  if (preview.messageCount === 0) {
    feedback.textContent = '现在没有未读邮件。';
    feedback.hidden = false;
    return false;
  }
  const count = `${preview.lowerBound ? '至少' : '约'} ${String(preview.messageCount)} 封`;
  return ctx.host.confirm(
    `整理当前${count}未读邮件？包括已归档邮件。已有 P1–P4 标签的会跳过。整理会使用模型额度，P2–P4 通常会归档。`,
    { confirmLabel: '开始整理' },
  );
}

export function unreadClassificationCard(
  ctx: ViewContext,
  initialStatus: ServiceStatus | null,
  onStatusRefresh?: () => Promise<void>,
): HTMLElement {
  let status = initialStatus;
  let batch = status?.unreadClassification;
  let busy = false;
  let left = false;
  let timer: number | undefined;
  const progress = el('div', { class: 'unread-progress', role: 'status', 'aria-live': 'polite' });
  const feedback = el('p', { class: 'hint warn', role: 'status', hidden: true });
  const start = kitButton('整理当前未读', () => void change('start'), { kind: 'primary' });
  const stop = kitButton('停止整理', () => void change('stop'), { kind: 'danger-quiet' });
  const refresh = kitButton('刷新进度', () => void load());

  const active = () =>
    batch?.state === UnreadClassification_State.SCANNING || batch?.state === UnreadClassification_State.RUNNING;
  const cancelRefresh = () => {
    window.clearTimeout(timer);
    timer = undefined;
  };

  const paint = () => {
    cancelRefresh();
    const running = active();
    const facts = modelFacts(status);
    const futureBatch = (ms(facts.nextBatch) ?? 0) > ctx.host.now();
    const hold = holdReason(status, batch, running, facts);
    fill(
      progress,
      ...batchLines(batch),
      hold === null ? null : el('p', { class: 'hint warn' }, hold),
      !running || status?.gmailWriteResumeTime !== undefined || !futureBatch
        ? null
        : nextBatchLine(status, facts.nextBatch, ctx.host.now()),
      running ? el('p', { class: 'meta' }, '进度每 30 秒自动更新。') : null,
    );
    start.disabled = busy || running || status === null;
    stop.hidden = !running;
    stop.disabled = busy || !running || !batch?.etag;
    refresh.disabled = busy;
    if (running && !busy && !left && !document.hidden) {
      timer = window.setTimeout(() => {
        if (!box.isConnected) leave();
        else if (!document.hidden) void load();
      }, PROGRESS_REFRESH_MS);
    }
  };

  const failure = (error: unknown) => {
    feedback.textContent = errorMessage(error);
    feedback.hidden = false;
  };

  const readStatus = async () => {
    ctx.refreshStatus();
    try {
      status = await ctx.status();
      batch = status.unreadClassification;
    } catch (error) {
      status = null;
      failure(error);
      return;
    }
    if (!left) await onStatusRefresh?.();
  };

  const load = async () => {
    if (busy || left) return;
    busy = true;
    feedback.hidden = true;
    paint();
    await readStatus();
    busy = false;
    paint();
  };

  const change = async (action: 'start' | 'stop') => {
    if (left || (action === 'start' ? start.disabled : stop.disabled)) return;
    busy = true;
    feedback.hidden = true;
    paint();
    const name = 'unreadClassification';
    try {
      if (action === 'start') {
        if (!(await confirmStart(ctx, feedback, () => !left)) || left) return;
        const requestId = newRequestId();
        batch = await withRetry(() => api.startUnreadClassification({ name, requestId }));
      } else if (batch?.etag) {
        const etag = batch.etag;
        const requestId = newRequestId();
        stop.textContent = '正在停止…';
        batch = await withRetry(() => api.stopUnreadClassification({ name, requestId, etag }));
      }
      if (!left) await readStatus();
    } catch (error) {
      failure(error);
    } finally {
      busy = false;
      stop.textContent = '停止整理';
      paint();
    }
  };

  const box = cardSection(progress, feedback, [start, stop, refresh]);
  const visibilityChanged = () => {
    if (!box.isConnected) leave();
    else if (document.hidden) cancelRefresh();
    else if (active()) void load();
  };
  const leave = () => {
    left = true;
    cancelRefresh();
    document.removeEventListener('visibilitychange', visibilityChanged);
  };
  document.addEventListener('visibilitychange', visibilityChanged);
  ctx.onLeave(leave);
  paint();
  return box;
}
