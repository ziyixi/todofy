/** Settings keeps mode and range undo, with old model evaluation readable as history. */
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import type { Label } from '@ziyixi/proto/mailsort/ui/v2/label_pb';
import {
  ClassificationProvider,
  Mode,
  ServiceStatus_AuthState,
  SettingsSchema,
  type ServiceStatus,
  type Settings,
} from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { api, errorMessage, newRequestId, withRetry } from '../api.ts';
import { card, segmented } from '../components.ts';
import { dateField, el, kitButton, selectField, timeField, toast, type DomOption } from '@ziyixi/ui-dom';
import {
  classificationProvider,
  classificationProviderName,
  labelText,
  MODE_HINTS,
  MODE_NAMES,
  ms,
} from '../format.ts';
import type { Host, ViewContext } from '../app.ts';
import { midnight } from '../mail.ts';
import { replayCard } from './replay.ts';
import { act, allLabels, frame, labelSelect } from './common.ts';
import { budgetCard } from './budget.ts';
import { classifierDetails, lostLogin, nextBatchLine } from './classifier.ts';

const MODES: readonly (readonly [Mode, string])[] = [Mode.OFF, Mode.SHADOW, Mode.LIVE].map(
  (mode) => [mode, MODE_NAMES[mode] ?? ''] as const,
);
const CLASSIFICATION_INTERVALS = [5, 15, 30, 60].map((minutes) => [minutes, `${String(minutes)} 分钟`] as const);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type Range = 'hour' | 'day' | 'week' | 'custom';

const RANGES: readonly (readonly [Range, string])[] = [
  ['hour', '1 小时'],
  ['day', '24 小时'],
  ['week', '7 天'],
  ['custom', '自定义'],
];

const SPANS: Readonly<Record<Exclude<Range, 'custom'>, number>> = { hour: HOUR, day: DAY, week: 7 * DAY };

/** The API's longest range undo (UndoLedgerEntriesRequest.end_time). */
const RANGE_MAX = 31 * DAY;

/** A preset range ends this far after the browser's clock, so a write the Worker's clock dates later is still in it. */
const CLOCK_SLACK = 10 * 60_000;

/** Ledger pages a preview reads at most: 20 x 50 entries, a week of writes at the daily cap's default. */
const PREVIEW_PAGES_MAX = 20;

/** Calls of one range undo at most: 30 x 20 entries, more than a month of writes at the daily cap's default. */
const UNDO_ROUNDS_MAX = 30;

function setMode(settings: Settings, mode: Mode, requestId: string): Promise<Settings> {
  return api.updateSettings({
    settings: create(SettingsSchema, { name: 'settings', mode, etag: settings.etag }),
    updateMask: { paths: ['mode', 'etag'] },
    requestId,
  });
}

/** The owner chose 正式, but the grant is read-only (mint-token's readonly scope): nothing would be written. */
function readOnly(settings: Settings, status: ServiceStatus | null): boolean {
  return (
    settings.mode === Mode.LIVE &&
    status !== null &&
    status.authState === ServiceStatus_AuthState.OK &&
    !status.writeScope
  );
}

function modeCard(
  settings: Settings,
  status: ServiceStatus | null,
  ctx: ViewContext,
  reload: () => Promise<void>,
): HTMLElement {
  const after = async () => {
    ctx.refreshStatus();
    await reload();
  };
  const choose = async (mode: Mode) => {
    if (mode === settings.mode) return;
    if (
      mode === Mode.LIVE &&
      !(await ctx.host.confirm(
        '切到正式？新邮件会打上 P1、P2、P3、P4 标签。P1 留在收件箱，P2、P3、P4 自动归档，未读状态保持不变。',
        { confirmLabel: '切到正式' },
      ))
    )
      return;
    await act((requestId) => setMode(settings, mode, requestId), `已切到${MODE_NAMES[mode] ?? ''}`, after);
  };
  const limited = settings.effectiveMode !== settings.mode;
  const problem =
    lostLogin(status) ??
    (!limited && readOnly(settings, status)
      ? 'Gmail 只读授权，还不会写入：在本机运行 mint-token.mjs --scope modify'
      : null);
  const line = limited
    ? `受部署上限限制，按${MODE_NAMES[settings.effectiveMode] ?? '—'}运行`
    : (MODE_HINTS[settings.mode] ?? '');
  return card(
    '模式',
    '',
    segmented('模式', MODES, settings.mode, (mode) => void choose(mode)),
    el('p', { class: problem === null ? 'hint' : 'hint warn' }, problem ?? line),
  );
}

const PROVIDERS: Readonly<Record<string, string>> = {
  codex: 'VPS Codex',
  openai: 'OpenAI API',
  anthropic: 'Claude API',
  google: 'Gemini API',
};

/** The catalog's text models by provider, name and route; the saved one stays listed when the catalog lacks it. */
function modelChoices(
  models: Settings['availableModels'],
  current: string,
  provider: ClassificationProvider,
): DomOption<string>[] {
  const choices: DomOption<string>[] = models.map((item) => ({
    value: item.id,
    label: `${PROVIDERS[item.provider] ?? item.provider} · ${item.displayName || item.id} (${item.id})${item.configured ? '' : ' · 未配置'}`,
    disabled: !item.configured,
  }));
  if (!models.some((item) => item.id === current))
    choices.push({
      value: current,
      label: `${classificationProviderName(provider)} · ${current} · 目录不可用`,
      disabled: true,
    });
  return choices;
}

/** The button of a kit select drawn with its label beside it. */
function trigger(field: HTMLElement): HTMLButtonElement {
  const found = field.querySelector<HTMLButtonElement>('button.pc-select');
  if (found === null) throw new Error('not a kit select');
  return found;
}

function providerCard(
  settings: Settings,
  status: ServiceStatus | null,
  ctx: ViewContext,
  reload: () => Promise<void>,
): HTMLElement {
  const selected = classificationProvider(settings.classificationProvider);
  const currentModel =
    settings.classificationModel || (selected === ClassificationProvider.CODEX ? 'gpt-6.1-sol' : 'claude-opus-5-5');
  const currentEffort = settings.classificationModel ? settings.classificationEffort : 'medium';
  const models = settings.availableModels.filter((model) => model.kind === 'text');
  let chosenModel = currentModel;
  let chosenEffort = currentEffort;
  const model = selectField({
    label: '分类模型',
    showLabel: true,
    name: 'classification_model',
    value: currentModel,
    options: modelChoices(models, currentModel, selected),
    onChange: (value) => {
      chosenModel = value;
      paintEfforts(chosenEffort);
      refresh();
    },
  });
  // The efforts depend on the model: a new model draws the choice again.
  let effort: HTMLElement = el('div');
  let effortCount = 0;
  const paintEfforts = (desired: string) => {
    const offered = models.find((item) => item.id === chosenModel)?.efforts ?? [currentEffort];
    const values = offered.length ? offered : [''];
    chosenEffort = values.includes(desired) ? desired : values.includes('medium') ? 'medium' : (values[0] ?? '');
    effortCount = values.length;
    const next = selectField({
      label: '推理强度',
      showLabel: true,
      name: 'classification_effort',
      value: chosenEffort,
      options: values.map((value) => ({ value, label: value || '默认' })),
      onChange: (value) => {
        chosenEffort = value;
        refresh();
      },
    });
    effort.replaceWith(next);
    effort = next;
  };
  const feedback = el('p', { class: 'hint warn', role: 'status', 'aria-live': 'polite' });
  let saving = false;
  const refresh = () => {
    save.disabled =
      saving ||
      !models.find((item) => item.id === chosenModel)?.configured ||
      (chosenModel === currentModel && chosenEffort === currentEffort);
    trigger(model).disabled = saving || !models.length;
    trigger(effort).disabled = saving || effortCount < 2;
  };
  const save = kitButton(
    '保存模型',
    () =>
      void (async () => {
        if (saving) return;
        saving = true;
        refresh();
        feedback.textContent = '正在保存…';
        const requestId = newRequestId();
        try {
          await withRetry(() =>
            api.updateSettings({
              settings: create(SettingsSchema, {
                name: 'settings',
                classificationModel: chosenModel,
                classificationEffort: chosenEffort,
                etag: settings.etag,
              }),
              updateMask: { paths: ['classification_model', 'classification_effort', 'etag'] },
              requestId,
            }),
          );
          toast('分类模型已保存');
          ctx.refreshStatus();
          await reload();
        } catch (error) {
          feedback.textContent = errorMessage(error);
        } finally {
          saving = false;
          refresh();
        }
      })(),
    { kind: 'primary' },
  );
  paintEfforts(currentEffort);
  refresh();
  return card(
    '分类引擎',
    '',
    model,
    effort,
    save,
    el('p', { class: 'hint' }, '切换从下一批生效；已分类邮件不重判。'),
    models.length ? null : el('p', { class: 'hint warn' }, '模型目录暂不可用，请刷新重试。'),
    classifierDetails(status, ctx.host.now(), selected),
    feedback,
  );
}

function intervalCard(
  settings: Settings,
  status: ServiceStatus | null,
  ctx: ViewContext,
  reload: () => Promise<void>,
): HTMLElement {
  const selected = settings.classificationIntervalMinutes || 15;
  let saving = false;
  const save = async (minutes: number) => {
    if (saving || minutes === selected) return;
    saving = true;
    for (const control of choices.querySelectorAll('button')) control.disabled = true;
    try {
      await act(
        (requestId) =>
          api.updateSettings({
            settings: create(SettingsSchema, {
              name: 'settings',
              classificationIntervalMinutes: minutes,
              etag: settings.etag,
            }),
            updateMask: { paths: ['classification_interval_minutes', 'etag'] },
            requestId,
          }),
        `自动分类间隔已设为 ${String(minutes)} 分钟`,
        async () => {
          ctx.refreshStatus();
          await reload();
        },
      );
    } finally {
      saving = false;
      for (const control of choices.querySelectorAll('button')) control.disabled = false;
    }
  };
  const choices = segmented('自动分类间隔', CLASSIFICATION_INTERVALS, selected, (minutes) => void save(minutes));
  const next =
    status?.classifier === undefined &&
    classificationProvider(settings.classificationProvider) === ClassificationProvider.CLAUDE
      ? status?.claudeBudget?.nextBatchTime
      : status?.classifier?.nextBatchTime;
  return card(
    '自动分类间隔',
    '',
    choices,
    el(
      'p',
      { class: 'hint' },
      '自动分类只补最近 48 小时的 Inbox 未分类邮件，已读也处理；已归档和更早的邮件不自动回扫。',
    ),
    el('p', { class: 'hint' }, 'Gmail 维护检查仍每 5 分钟运行。积压批次、失败重试和额度等待沿用各自的时间。'),
    nextBatchLine(status, next, ctx.host.now()),
  );
}

/**
 * How many entries of [from, to) a range undo would take back (of `label` when set): the ledger's pages, newest
 * first, until one reaches back before `from`. `capped` when it stopped at PREVIEW_PAGES_MAX first.
 */
async function countUndoable(from: number, to: number, label: string): Promise<{ count: number; capped: boolean }> {
  let count = 0;
  let pageToken = '';
  for (let page = 0; page < PREVIEW_PAGES_MAX; page++) {
    const answer = await api.listLedgerEntries({ pageSize: 50, pageToken, label });
    for (const entry of answer.ledgerEntries) {
      const at = ms(entry.createTime) ?? 0;
      if (entry.undoable && at >= from && at < to) count += 1;
    }
    const oldest = ms(answer.ledgerEntries.at(-1)?.createTime) ?? 0;
    if (answer.nextPageToken === '' || oldest < from) return { count, capped: false };
    pageToken = answer.nextPageToken;
  }
  return { count, capped: true };
}

/**
 * Undoes every undoable entry of [from, to) (of `label` only when set), 20 per call, each tried once, and answers the
 * totals; it stops early when Google stopped answering.
 */
async function undoAll(
  from: number,
  to: number,
  label: string,
): Promise<{ undone: number; failed: number; remaining: number }> {
  const totals = { undone: 0, failed: 0, remaining: 0 };
  let resumeToken = '';
  for (let round = 0; round < UNDO_ROUNDS_MAX; round++) {
    const requestId = newRequestId();
    const answer = await withRetry(() =>
      api.undoLedgerEntries({
        startTime: timestampFromMs(from),
        endTime: timestampFromMs(to),
        label,
        resumeToken,
        requestId,
      }),
    );
    totals.undone += answer.undoneCount;
    totals.failed += answer.failedCount;
    totals.remaining = answer.remainingCount;
    resumeToken = answer.nextResumeToken;
    if (resumeToken === '') break;
  }
  return totals;
}

function undoCard(labels: readonly Label[], host: Host): HTMLElement {
  let range: Range = 'day';
  const result = el('div', { class: 'actions', 'aria-live': 'polite' });
  const ranges = el('div');
  const clear = () => {
    result.replaceChildren();
  };
  // The custom range: a day and a time at each end. Without a time it is the whole day, the last one too.
  const chosen = { startDay: '', startTime: '', endDay: '', endTime: '', label: '' };
  const pick = (key: keyof typeof chosen) => (value: string) => {
    chosen[key] = value;
    clear();
  };
  const end = (side: string, day: 'startDay' | 'endDay', time: 'startTime' | 'endTime') =>
    el(
      'div',
      { class: 'range-end' },
      dateField({ label: `${side}日期`, showLabel: true, value: '', clearable: true, onChange: pick(day) }),
      timeField({ label: `${side}时间`, value: '', onChange: pick(time) }),
    );
  const custom = el(
    'div',
    { class: 'range', hidden: true },
    end('开始', 'startDay', 'startTime'),
    end('结束', 'endDay', 'endTime'),
  );
  const moment = (day: string, time: string) => (day === '' ? NaN : Date.parse(`${day}T${time || '00:00'}`));
  const lastMoment = (day: string, time: string) =>
    day === '' || time !== '' ? moment(day, time) : midnight(moment(day, ''), -1);
  const label = labelSelect(labels, '', '全部分级', pick('label'));
  const paintRanges = () => {
    ranges.replaceChildren(
      segmented('时间', RANGES, range, (value) => {
        range = value;
        custom.hidden = value !== 'custom';
        paintRanges();
        clear();
      }),
    );
  };

  const bounds = (): [number, number] | string => {
    if (range !== 'custom') {
      const to = host.now() + CLOCK_SLACK;
      return [to - CLOCK_SLACK - SPANS[range], to];
    }
    const from = moment(chosen.startDay, chosen.startTime);
    const to = lastMoment(chosen.endDay, chosen.endTime);
    if (!Number.isFinite(from) || !Number.isFinite(to)) return '请选择开始和结束时间';
    if (to <= from) return '结束时间要晚于开始时间';
    if (to - from > RANGE_MAX) return '最多 31 天';
    return [from, to];
  };
  const undo = async (from: number, to: number, only: string) => {
    for (const node of result.querySelectorAll('button')) node.disabled = true;
    try {
      const { undone, failed, remaining } = await undoAll(from, to, only);
      toast(
        `已撤销 ${String(undone)} 条${failed > 0 ? `，${String(failed)} 条失败` : ''}${remaining > 0 ? `，还剩 ${String(remaining)} 条` : ''}`,
        { tone: failed > 0 ? 'danger' : 'ok' },
      );
    } catch (error) {
      toast(errorMessage(error), { tone: 'danger' });
    }
    clear();
  };
  const preview = async () => {
    const span = bounds();
    if (typeof span === 'string') {
      toast(span, { tone: 'info' });
      return;
    }
    const [from, to] = span;
    const only = chosen.label;
    result.replaceChildren(el('span', { class: 'hint' }, '正在统计…'));
    try {
      const { count, capped } = await countUndoable(from, to, only);
      if (count === 0) {
        result.replaceChildren(el('span', { class: 'hint' }, '这段时间没有可撤销的写入'));
        return;
      }
      const scope = only === '' ? '' : `“${labelText(only, labels)}”的`;
      result.replaceChildren(
        el('span', {}, `将撤销${scope} ${capped ? '至少 ' : ''}${String(count)} 条`),
        kitButton('确认撤销', () => void undo(from, to, only), { kind: 'primary' }),
        kitButton('取消', clear, { kind: 'quiet' }),
      );
    } catch (error) {
      clear();
      toast(errorMessage(error), { tone: 'danger' });
    }
  };
  paintRanges();
  return card(
    '撤销',
    '',
    el('p', { class: 'hint' }, '撤掉本应用在 Gmail 打的标签，归档的邮件回到收件箱。'),
    ranges,
    custom,
    el(
      'div',
      { class: 'actions' },
      label,
      kitButton('预览', () => void preview()),
    ),
    result,
  );
}

export async function renderSettings(ctx: ViewContext): Promise<void> {
  const prompt = ctx.prompt();
  prompt.show();
  const reload: () => Promise<void> = await frame(ctx, '设置', async (body) => {
    // The header's status (its grant) only adds a line: without it the page still works.
    const [settings, labels, status] = await Promise.all([
      api.getSettings({ name: 'settings' }),
      allLabels(),
      ctx.status().catch(() => null),
    ]);
    body.replaceChildren(
      modeCard(settings, status, ctx, () => reload()),
      providerCard(settings, status, ctx, () => reload()),
      intervalCard(settings, status, ctx, () => reload()),
      ...(status === null ? [] : [budgetCard(status, ctx.host.now())]),
      prompt.box,
      undoCard(labels, ctx.host),
      await replayCard(labels),
    );
  });
}
