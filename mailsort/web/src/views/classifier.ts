/** The selected classifier's status, shared by settings and overview, and what keeps mail from being sorted at all. */
import type { Timestamp } from '@ziyixi/proto/protobuf/wkt';
import {
  ClassificationProvider,
  Mode,
  ServiceStatus_AuthState,
  type ServiceStatus,
} from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { el } from '@ziyixi/ui-dom';
import {
  classificationProvider,
  classificationProviderName,
  classifierErrorMessage,
  MODE_HINTS,
  ms,
  relative,
  when,
} from '../format.ts';

type Classifier = NonNullable<ServiceStatus['classifier']>;

/** Gmail refuses the login, or never had one, in the words of the page's status line. Null while the login works. */
export function loginProblem(status: ServiceStatus | null): string | null {
  if (status?.authState === ServiceStatus_AuthState.FAILED) return 'Gmail 授权失效';
  return status?.authState === ServiceStatus_AuthState.NOT_CONFIGURED ? 'Gmail 未授权' : null;
}

/** The same, with what the owner does about it. */
export function lostLogin(status: ServiceStatus | null): string | null {
  const problem = loginProblem(status);
  return problem === null ? null : `${problem}，新邮件不会分拣：在本机运行 mint-token.mjs --scope modify`;
}

const isOff = (status: ServiceStatus | null): boolean => status?.effectiveMode === Mode.OFF;

/** What the window 分拣 says first: why nothing is sorted and the one step that changes it, or that 影子 only looks. */
export function sortingNote(status: ServiceStatus | null): HTMLElement | null {
  const problem = lostLogin(status) ?? (isOff(status) ? '已关闭，新邮件不会分拣：在“分拣设置”里切换模式' : null);
  if (problem !== null) return el('p', { class: 'hint warn' }, problem);
  return status?.effectiveMode === Mode.SHADOW ? el('p', { class: 'hint' }, `影子：${MODE_HINTS[Mode.SHADOW]}`) : null;
}

/**
 * When the model may decide next. A time that has passed only means that nothing waited then; with the login lost, the
 * mode off or no model behind it there is no next batch to speak of.
 */
export function nextBatchLine(
  status: ServiceStatus | null,
  next: Timestamp | undefined,
  now: number,
): HTMLElement | null {
  if (loginProblem(status) !== null || isOff(status)) return null;
  const at = ms(next);
  if (at !== null && at <= now && status?.classifier?.configured === false) return null;
  let text = '下批判断时间尚未提供';
  if (at !== null)
    text = at > now ? `下批判断最早在 ${relative(next, now)}（${when(next)}）。` : '现在有新邮件就会判断。';
  return el('p', { class: 'hint' }, text);
}

/** What an older service that reports no classifier says while Claude is selected: its budget's facts and model. */
function legacyFacts(status: ServiceStatus | null, selected: ClassificationProvider) {
  if (selected !== ClassificationProvider.CLAUDE || status?.classifier !== undefined) return undefined;
  const budget = status?.claudeBudget;
  return {
    model: budget?.model || status?.decisionModel,
    effort: budget?.effort,
    lastErrorCode: budget?.lastErrorCode,
    nextBatchTime: budget?.nextBatchTime,
  };
}

/** The selected provider's facts: its own status when the service reports that provider, else the legacy ones. */
function classifierFacts(status: ServiceStatus | null, selected: ClassificationProvider) {
  const current = status?.classifier;
  const classifier: Classifier | undefined =
    current !== undefined && classificationProvider(current.provider) === selected ? current : undefined;
  const legacy = legacyFacts(status, selected);
  return {
    classifier,
    model: classifier?.model || legacy?.model || '模型未提供',
    effort: classifier?.effort || legacy?.effort || 'effort 未提供',
    error: classifier?.lastErrorCode ?? legacy?.lastErrorCode ?? '',
    next: classifier?.nextBatchTime ?? legacy?.nextBatchTime,
  };
}

function configuredNote(classifier: Classifier | undefined): HTMLElement {
  let text = '配置状态未提供，请刷新或等待服务更新。';
  if (classifier !== undefined) text = classifier.configured ? '已配置' : '尚未配置，下一批无法分类';
  return el('p', { class: classifier?.configured === false ? 'hint warn' : 'hint' }, text);
}

function billingNote(selected: ClassificationProvider): HTMLElement | null {
  if (selected === ClassificationProvider.CODEX)
    return el('p', { class: 'hint' }, '使用 Codex 订阅额度，不计入 Claude API 月费用。');
  if (selected === ClassificationProvider.OPENAI || selected === ClassificationProvider.GOOGLE)
    return el('p', { class: 'hint' }, '按 API 计费，用量和费用见 Model Router。Claude 的本地月上限仅适用于 Claude。');
  return null;
}

export function classifierDetails(
  status: ServiceStatus | null,
  now: number,
  selected = classificationProvider(status?.classifier?.provider),
): HTMLElement {
  const { classifier, model, effort, error, next } = classifierFacts(status, selected);
  const interval = classifier?.classificationIntervalMinutes ?? 0;
  return el(
    'div',
    {},
    el('p', { class: 'hint' }, `${classificationProviderName(selected)} · ${model} · ${effort}`),
    configuredNote(classifier),
    billingNote(selected),
    el(
      'p',
      { class: 'hint' },
      interval > 0 ? `自动分类间隔 ${String(interval)} 分钟，可在设置中调整。` : '自动分类间隔尚未提供',
    ),
    el('p', { class: 'hint' }, '范围：最近 48 小时的 Inbox 未分类邮件，不区分已读、未读。'),
    nextBatchLine(status, next, now),
    classifier?.lastSuccessTime === undefined
      ? null
      : el('p', { class: 'meta' }, `最近成功 ${when(classifier.lastSuccessTime)}`),
    error === '' ? null : el('p', { class: 'hint warn' }, `最近一次请求：${classifierErrorMessage(selected, error)}`),
  );
}
