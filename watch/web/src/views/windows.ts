/**
 * What a click on the first screen opens: one window, its chart first. A page's 28 days and one day's changes with their
 * diffs, a day over all pages, how often pages are checked, what could not be read, and how long one way of reading
 * takes. A pick inside a window changes that window (`from`); a second one never opens.
 */
import { bars, chartBox, columns, matrix, monthDay, openDetail, type DetailWindow } from '@ziyixi/ui-charts';
import { el, emptyState, type Child } from '@ziyixi/ui-dom';
import type { ReadActivity_Method } from '@ziyixi/proto/watch/ui/v1/activity_pb';
import { Change_State, type Change } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { FailureReason, type Watch } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import {
  averageSeconds,
  checkTotals,
  dayOf,
  daysOf,
  dayTotals,
  intervalCounts,
  intervalOf,
  lastActive,
  methodOf,
  NOTHING,
  type DayCount,
  type History,
} from '../activity.ts';
import { api, errorMessage } from '../api.ts';
import type { ViewContext } from '../app.ts';
import { failureText, healthGroup, intervalText, METHODS, ms, secondsText, watchIdOf, watchState } from '../format.ts';
import { changeCard } from './changes.ts';

export interface WindowData {
  readonly ctx: ViewContext;
  readonly history: History;
  /** By ID; a watch whose settings change in a window is replaced here. */
  readonly watches: Map<string, Watch>;
  /** Called after a change was read or a line ignored in a window. */
  readonly changed: () => void;
}

export const CHANGED = { name: '有变化', colour: 1 } as const;
export const FILTERED = { name: '被过滤', colour: 7 } as const;

/** Changes read for one day at most: every change the Worker keeps of a watch. */
const PAGES_MAX = 4;

/** Opens the window, or changes the open one (`from`). The browser's back leaves the page it stands over: it closes. */
function show(from: DetailWindow | undefined, title: string, ...body: Child[]): DetailWindow {
  if (from !== undefined) {
    from.show(title, ...body);
    return from;
  }
  const opened = openDetail(title, ...body);
  window.addEventListener('popstate', opened.close, { once: true });
  return opened;
}

const lead = (...text: Child[]) => el('p', { class: 'pc-detail-lead' }, ...text);
const heading = (text: string) => el('h3', {}, text);

/** 打不开的从 10/1 开始记录: why the days before stay empty. */
export function countedSince({ days, countedFrom }: History, what: string): string {
  return `${what}从 ${monthDay(days[Math.min(countedFrom, days.length - 1)] ?? 0)} 开始记录`;
}

function sinceNote(history: History): HTMLElement | null {
  return history.countedFrom > 0 ? lead(countedSince(history, '')) : null;
}

export interface Row {
  readonly name: string;
  readonly side: string;
  readonly text?: string;
  readonly unread?: boolean;
}

/** A row of a list that opens something: a name, a quieter word at its right and a line under it. */
export function rowButton({ name, side, text, unread = false }: Row, pick: () => void): HTMLElement {
  const row = el(
    'button',
    { type: 'button', class: 'pc-chart-row pc-chart-pick' },
    el(
      'span',
      { class: 'pc-chart-row-line' },
      unread && el('i', { class: 'unread', role: 'img', 'aria-label': '没读' }),
      el('span', { class: 'pc-chart-row-name' }, name),
      el('span', { class: 'pc-chart-row-sub' }, side),
    ),
    text !== undefined && el('span', { class: 'row-text' }, text),
  );
  row.addEventListener('click', pick);
  return el('li', {}, row);
}

/** The changes a day by one count of days, with `selected` lit and every other day one click away. */
function changeColumns(history: History, counts: readonly DayCount[], selected: number, pick: (day: number) => void) {
  return chartBox(
    columns({
      label: '每天的变化',
      at: history.days.map(monthDay),
      series: [
        { ...CHANGED, values: counts.map((count) => count.changed) },
        { ...FILTERED, values: counts.map((count) => count.filtered) },
      ],
      height: 150,
      every: 3,
      selected,
      pick,
    }),
  );
}

/** Whether the page could be read, day by day; nothing for a page that always was. */
function readingRow(history: History, counts: readonly DayCount[]): HTMLElement | null {
  if (counts.every(({ failed }) => failed === 0)) return null;
  const cells = counts.map(({ failed, broken }, day) => {
    if (failed === 0) return day < history.countedFrom ? ({ state: 'unknown' } as const) : ({ state: 'ok' } as const);
    return { state: broken > 0 ? 'danger' : 'warn', text: `${String(failed)} 次没读到` } as const;
  });
  return chartBox(
    matrix({
      label: '每天能不能读到',
      at: history.days.map(monthDay),
      rows: [{ name: '读取', cells }],
      every: 3,
    }),
  );
}

/** The watch's changes found on day `day`, newest first. */
async function changesOn({ days }: History, id: string, day: number): Promise<Change[]> {
  const found: Change[] = [];
  let pageToken = '';
  for (let page = 0; page < PAGES_MAX; page += 1) {
    const answer = await api.listChanges({ parent: `watches/${id}`, pageSize: 50, pageToken });
    found.push(...answer.changes.filter((change) => dayOf(days, ms(change.detectTime) ?? 0) === day));
    const oldest = ms(answer.changes.at(-1)?.detectTime);
    pageToken = answer.nextPageToken;
    if (pageToken === '' || (oldest !== null && oldest < (days[day] ?? 0))) break;
  }
  return found;
}

/** The day's changes as cards, in place of `list`'s content. */
async function fillChanges(data: WindowData, id: string, day: number, list: HTMLElement): Promise<void> {
  const { ctx, history, watches } = data;
  const counts = daysOf(history, id)[day] ?? NOTHING;
  const reload = async () => {
    watches.set(id, await api.getWatch({ name: `watches/${id}` }));
    await fillChanges(data, id, day, list);
    data.changed();
  };
  try {
    const changes = await changesOn(history, id, day);
    const cards = changes.map((change) =>
      changeCard(ctx, change, {
        showWatch: false,
        ignorable: change.state === Change_State.SUPPRESSED,
        ignoredLines: watches.get(id)?.normalize?.ignoredLines ?? [],
        onChange: () => void reload(),
      }),
    );
    const kept = counts.changed + counts.filtered === 0 ? '这天没有变化' : '这天的变化已经清掉了，只留下次数';
    list.replaceChildren(...(cards.length === 0 ? [emptyState(kept)] : cards));
  } catch (error) {
    list.replaceChildren(el('p', { class: 'status' }, errorMessage(error)));
  }
}

/** How a watch stands, in words, and the way to its settings. */
function watchLead(data: WindowData, id: string, watch: Watch, close: () => void): HTMLElement {
  const failure = watch.health?.lastFailure ?? FailureReason.UNSPECIFIED;
  const state = failure === FailureReason.UNSPECIFIED ? watchState(watch).label : failureText(failure);
  const link = el('a', { href: `/watches/${id}`, class: 'pc-link' }, '设置和全部变化');
  link.addEventListener('click', (event) => {
    event.preventDefault();
    close();
    data.ctx.go(`/watches/${id}`);
  });
  return lead(`${intervalText(intervalOf(watch))}检查 · ${METHODS[methodOf(watch)] ?? ''} · ${state} · `, link);
}

/** One page: its 28 days, whether it could be read, and one day's changes with their diffs. */
export function openPage(data: WindowData, id: string, picked?: number, from?: DetailWindow): void {
  const { history, watches } = data;
  const watch = watches.get(id);
  const counts = daysOf(history, id);
  const last = lastActive(counts);
  const day = picked ?? (last < 0 ? history.days.length - 1 : last);
  const list = el('div', { class: 'list' }, el('p', { class: 'status' }, '加载中…'));
  const opened: DetailWindow = show(
    from,
    watch?.displayName ?? id,
    watch === undefined ? null : watchLead(data, id, watch, () => opened.close()),
    changeColumns(history, counts, day, (next) => openPage(data, id, next, opened)),
    readingRow(history, counts),
    heading(`${monthDay(history.days[day] ?? 0)} 的变化`),
    list,
  );
  void fillChanges(data, id, day, list);
}

/** One day over all pages: which ones changed, and how much of it was noise. */
export function openDay(data: WindowData, day: number, from?: DetailWindow): void {
  const { history, watches } = data;
  const totals = dayTotals(history);
  const { changed, filtered } = totals[day] ?? NOTHING;
  const parts = [...watches]
    .map(([id, watch]) => ({ id, name: watch.displayName, count: daysOf(history, id)[day] ?? NOTHING }))
    .filter(({ count }) => count.changed + count.filtered > 0)
    .sort((a, b) => b.count.changed - a.count.changed || b.count.filtered - a.count.filtered)
    .map(({ id, name, count }) => ({
      name,
      value: count.changed + count.filtered,
      text: count.changed === 0 ? '都是噪声' : `${String(count.changed)} 处变化`,
      ...(count.filtered === 0 ? {} : { sub: `过滤 ${String(count.filtered)} 处` }),
      colour: count.changed === 0 ? FILTERED.colour : CHANGED.colour,
      pick: () => openPage(data, id, day, opened),
    }));
  const opened: DetailWindow = show(
    from,
    `${monthDay(history.days[day] ?? 0)} 的变化`,
    lead(`${String(changed)} 处有变化，${String(filtered)} 处被过滤`),
    changeColumns(history, totals, day, (next) => openDay(data, next, opened)),
    heading('变了哪些页面'),
    parts.length === 0
      ? emptyState('这天没有页面变化')
      : chartBox(bars({ label: '变了哪些页面', parts, columns: parts.length > 5 ? 2 : 1 })),
  );
}

/** The checks a day, by the way the pages were read. */
export function checksChart(history: History, height: number): HTMLElement {
  return chartBox(
    columns({
      label: '每天检查多少次',
      at: history.days.map(monthDay),
      series: history.reads
        .filter((read) => read.checks.some((count) => (count ?? 0) > 0))
        .map((read) => ({ name: METHODS[read.method] ?? '', values: read.checks })),
      height,
      every: 3,
    }),
  );
}

/** How many checks a day, and how often the pages are checked. */
export function openChecks(data: WindowData): void {
  const { history, watches } = data;
  const intervals = intervalCounts([...watches.values()]).map(([minutes, count]) => ({
    name: intervalText(minutes),
    value: count,
    text: `${String(count)} 个页面`,
  }));
  show(
    undefined,
    '每天检查多少次',
    sinceNote(history),
    checksChart(history, 180),
    heading('多久检查一次'),
    intervals.length === 0 ? emptyState('没有在盯的页面') : chartBox(bars({ label: '多久检查一次', parts: intervals })),
  );
}

/** Checks that read nothing: how many a day, the pages that fail now, and those that failed most. */
export function openFailures(data: WindowData): void {
  const { history, watches } = data;
  const failing = [...watches.values()].filter((watch) => healthGroup(watch) !== null);
  const most = [...watches]
    .map(([id, watch]) => ({
      id,
      name: watch.displayName,
      failed: daysOf(history, id).reduce((n, d) => n + d.failed, 0),
    }))
    .filter(({ failed }) => failed > 0)
    .sort((a, b) => b.failed - a.failed)
    .slice(0, 8)
    .map(({ id, name, failed }) => ({
      name,
      value: failed,
      text: `${String(failed)} 次`,
      colour: 'warn' as const,
      pick: () => openPage(data, id, undefined, opened),
    }));
  const opened: DetailWindow = show(
    undefined,
    '哪天没读到页面',
    sinceNote(history),
    chartBox(
      columns({
        label: '每天有多少次没读到页面',
        at: history.days.map(monthDay),
        series: [{ name: '没读到', values: checkTotals(history, 'failed'), colour: 'warn' }],
        height: 150,
        every: 3,
        format: (value) => `${String(value)} 次`,
      }),
    ),
    heading('现在读不到的页面'),
    failing.length === 0
      ? emptyState('现在每个页面都能读到')
      : el(
          'ul',
          { class: 'pc-chart-rows' },
          ...failing.map((watch) =>
            rowButton(
              {
                name: watch.displayName,
                side: watchState(watch).label,
                text: failureText(watch.health?.lastFailure ?? FailureReason.UNSPECIFIED, watch.health?.lastHttpStatus),
              },
              () => openPage(data, watchIdOf(watch.name), undefined, opened),
            ),
          ),
        ),
    most.length > 0 && heading('28 天里没读到最多的'),
    most.length > 0 && chartBox(bars({ label: '28 天里没读到最多的页面', parts: most })),
  );
}

/** One way of reading: how long an answer took each day, and the pages read this way. */
export function openMethod(data: WindowData, method: ReadActivity_Method): void {
  const { history, watches } = data;
  const name = METHODS[method] ?? '';
  const read = history.reads.find((each) => each.method === method);
  const seconds = history.days.map((_, day) => (read === undefined ? null : averageSeconds(read, day)));
  const usual = read === undefined ? null : averageSeconds(read, 0, history.days.length - 1);
  const pages = [...watches].filter(([, watch]) => methodOf(watch) === method);
  const opened: DetailWindow = show(
    undefined,
    `${name}要多久`,
    sinceNote(history),
    chartBox(
      columns({
        label: `${name}每天平均要多久`,
        at: history.days.map(monthDay),
        series: [{ name, values: seconds }],
        height: 180,
        every: 3,
        format: secondsText,
        ...(usual === null ? {} : { reference: { value: usual, name: `平均 ${secondsText(usual)}` } }),
      }),
    ),
    heading(`这样读取的 ${String(pages.length)} 个页面`),
    el(
      'ul',
      { class: 'pc-chart-rows', 'data-columns': '2' },
      ...pages.map(([id, watch]) =>
        rowButton({ name: watch.displayName, side: intervalText(intervalOf(watch)) }, () =>
          openPage(data, id, undefined, opened),
        ),
      ),
    ),
  );
}
