/** 设置's card of what Claude cost in the last thirty days, and when its next batch may run. */
import { ClassificationProvider, type ServiceStatus } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { el } from '@ziyixi/ui-dom';
import { card } from '../components.ts';
import { classificationProvider, classificationProviderName, claudeErrorMessage, when } from '../format.ts';
import { nextBatchLine } from './classifier.ts';

type ClaudeBudget = NonNullable<ServiceStatus['claudeBudget']>;

/** When the next batch may run while Claude classifies, else which provider does. */
function nextBatch(status: ServiceStatus, usage: ClaudeBudget, active: boolean, now: number): HTMLElement | null {
  if (!active)
    return el(
      'p',
      { class: 'hint' },
      `当前使用 ${classificationProviderName(classificationProvider(status.classifier?.provider))}，其用量见 Model Router 控制台；这里保留 Claude API 的费用记录。`,
    );
  return nextBatchLine(status, usage.nextBatchTime, now);
}

function lastError(usage: ClaudeBudget, active: boolean): HTMLElement | null {
  if (usage.lastErrorCode === '') return null;
  return el(
    'p',
    { class: active ? 'hint warn' : 'hint' },
    `${active ? '最近一次请求' : 'Claude 历史请求'}：${claudeErrorMessage(usage.lastErrorCode)}`,
  );
}

/** Claude's usage comes only from the returned budget record; an older response is not zero spend. */
export function budgetCard(status: ServiceStatus, now: number): HTMLElement {
  const usage = status.claudeBudget;
  const active = classificationProvider(status.classifier?.provider) === ClassificationProvider.CLAUDE;
  const title = active ? 'Claude 模型与用量' : 'Claude 历史用量（当前未使用）';
  if (usage === undefined)
    return card(
      title,
      '',
      el('p', { class: active ? 'hint warn' : 'hint' }, 'Claude 用量未提供，请刷新或等待服务更新。'),
    );
  const dollars = (value: number) => `US$ ${value.toFixed(2)}`;
  const note = usage.providerLimitReached
    ? '已到模型路由给的花费上限，剩余邮件每小时再试一次，到下一期预算开始就会继续。'
    : '';
  const waiting =
    active && status.deferredCount > 0 ? `${String(status.deferredCount)} 封暂缓，后台按额度或重试时间继续` : '';
  return card(
    title,
    '最近 30 天',
    el(
      'p',
      { class: 'hint' },
      '最近 30 天（UTC 日）Claude API 合计，包含用过的所有 Claude 模型。提示词可在设置中编辑。',
    ),
    el('p', {}, `费用 ${dollars(usage.spentUsd)}。上限和它从哪天算起由模型路由统一管，见它的用量页。`),
    el(
      'p',
      { class: 'hint' },
      `本应用记录的 API 用量：输入总计（含缓存）${String(usage.inputTokens)} token · 输出（含思考）${String(usage.outputTokens)} token · 思考明细${usage.thinkingTokens === undefined ? '未提供' : ` ${String(usage.thinkingTokens)} token`}`,
    ),
    el(
      'p',
      { class: 'hint' },
      `缓存读取 ${String(usage.cacheReadTokens)} token · 缓存写入 ${String(usage.cacheWriteTokens)} token，均已计入输入总计。`,
    ),
    el('p', { class: 'hint' }, '本应用不请求提示缓存；缓存用量以 API 实际返回为准。'),
    el(
      'p',
      { class: 'hint' },
      '费用按这些用量及标价估算，不含赠金、折扣或本应用以外的调用；工作区消费以 Anthropic 账单为准。',
    ),
    nextBatch(status, usage, active, now),
    el(
      'p',
      { class: 'meta' },
      usage.lastRequestTime === undefined
        ? '尚无已记录用量的 Claude 响应'
        : `最近用量记录 ${when(usage.lastRequestTime)}`,
    ),
    lastError(usage, active),
    !active || (note === '' && waiting === '')
      ? null
      : el('p', { class: 'hint' }, [note, waiting].filter((text) => text !== '').join('；')),
  );
}
