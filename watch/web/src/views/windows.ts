/**
 * What a click on a chart or a line opens: one window, its chart first. One change with its diff, a page's 28 days and
 * one day's changes, a day over all pages, how often pages are checked, what could not be read, and how long one way of reading
 * takes. A pick inside a window changes that window (`from`); a second one never opens. A change shown in a window is
 * read: nothing more has to be pressed.
 */
import {
  bars,
  chartBox,
  columns,
  matrix,
  monthDay,
  openDetail,
  type DetailWindow,
  type MatrixCell,
} from '@ziyixi/ui-charts';
import { el, emptyState, fill, kitLink, toast, type Child } from '@ziyixi/ui-dom';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import type { ReadActivity_Method } from '@ziyixi/proto/watch/ui/v1/activity_pb';
import { Change_State, type Change } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { FailureReason, Watch_State, type Watch } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import {
  averageSeconds,
  checkTotals,
  dayOf,
  daysOf,
  dayTotals,
  endOfDays,
  intervalCounts,
  intervalOf,
  lastActive,
  methodOf,
  NOTHING,
  type DayCount,
  type History,
} from '../activity.ts';
import { api, errorMessage, newRequestId, withRetry } from '../api.ts';
import type { ViewContext } from '../app.ts';
import {
  failureText,
  healthGroup,
  intervalText,
  METHODS,
  ms,
  secondsText,
  watchIdOf,
  watchState,
  when,
} from '../format.ts';
import { changeCard } from './changes.ts';

export interface WindowData {
  readonly ctx: ViewContext;
  readonly history: History;
  /** By ID; a watch whose settings change in a window is replaced here. */
  readonly watches: Map<string, Watch>;
  /** Called after a line was ignored in a window, and with the names of the changes that were read by opening them. */
  readonly changed: (read: readonly string[]) => void;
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

/** The changes a day by one count of days, with `selected` lit (-1: none) and every other day one click away. */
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
      ...(selected < 0 ? {} : { selected }),
      pick,
    }),
  );
}

/** Whether a page could be read, day by day; unknown on the days nobody looked: before its watch, and while it is paused. */
export function readingCells(history: History, watch: Watch): MatrixCell[] {
  const { days, countedFrom } = history;
  const first = Math.max(countedFrom, dayOf(days, ms(watch.createTime) ?? 0));
  const last = watch.state === Watch_State.PAUSED ? dayOf(days, ms(watch.health?.lastCheckTime) ?? 0) : days.length;
  return daysOf(history, watchIdOf(watch.name)).map(({ failed, broken }, day) => {
    if (failed === 0) return { state: day < first || day > last ? 'unknown' : 'ok' };
    return { state: broken > 0 ? 'danger' : 'warn', text: `${String(failed)} 次没读到` };
  });
}

/** The same as one row; nothing for a page that always was. */
function readingRow(history: History, watch: Watch): HTMLElement | null {
  if (daysOf(history, watchIdOf(watch.name)).every(({ failed }) => failed === 0)) return null;
  return chartBox(
    matrix({
      label: '每天能不能读到',
      at: history.days.map(monthDay),
      rows: [{ name: '读取', cells: readingCells(history, watch) }],
      every: 3,
    }),
  );
}

/** The watch's changes found on day `day`, newest first. */
async function changesOn({ days }: History, id: string, day: number): Promise<Change[]> {
  const found: Change[] = [];
  const range = {
    startTime: timestampFromMs(days[day] ?? 0),
    endTime: timestampFromMs(days[day + 1] ?? endOfDays(days)),
  };
  let pageToken = '';
  for (let page = 0; page < PAGES_MAX; page += 1) {
    const answer = await api.listChanges({ parent: `watches/${id}`, pageSize: 50, pageToken, ...range });
    found.push(...answer.changes);
    pageToken = answer.nextPageToken;
    if (pageToken === '') break;
  }
  return found;
}

/** The filtered change of an earlier day that counts this day's as its repeats; null: there is none. */
async function repeatedOn({ days }: History, id: string, day: number): Promise<Change | null> {
  const start = days[day] ?? 0;
  const { changes } = await api.listChanges({
    parent: `watches/${id}`,
    filter: 'state = SUPPRESSED',
    pageSize: 1,
    endTime: timestampFromMs(start),
  });
  return changes.find(({ repeatCount, resolveTime }) => repeatCount > 0 && (ms(resolveTime) ?? 0) >= start) ?? null;
}

/** Marks those of `changes` read that are not: the owner has them in front of them. */
async function markRead(data: WindowData, changes: readonly Change[]): Promise<void> {
  const read: string[] = [];
  try {
    for (const { name, state } of changes) {
      if (state !== Change_State.CONFIRMED) continue;
      const requestId = newRequestId();
      await withRetry(() => api.acknowledgeChange({ name, requestId }));
      read.push(name);
    }
  } catch (error) {
    toast(errorMessage(error), { tone: 'danger' });
  }
  if (read.length > 0) data.changed(read);
}

/** A change's card in a window; `again` draws it anew once one of its lines was ignored. */
function cardOf(data: WindowData, change: Change, again: () => void): HTMLElement {
  const id = watchIdOf(change.name);
  const reload = async () => {
    data.watches.set(id, await api.getWatch({ name: `watches/${id}` }));
    again();
    data.changed([]);
  };
  return changeCard(data.ctx, change, {
    showWatch: false,
    ignorable: change.state === Change_State.SUPPRESSED,
    ignoredLines: data.watches.get(id)?.normalize?.ignoredLines ?? [],
    readHere: true,
    onChange: () => void reload(),
  });
}

/** The day's changes as cards, in place of `list`'s content. */
async function fillChanges(data: WindowData, id: string, day: number, list: HTMLElement): Promise<void> {
  const counts = daysOf(data.history, id)[day] ?? NOTHING;
  try {
    const own = await changesOn(data.history, id, day);
    const repeated = own.length === 0 && counts.filtered > 0 ? await repeatedOn(data.history, id, day) : null;
    // The window shows another day by now, or is closed: nobody saw them.
    if (!list.isConnected) return;
    const changes = repeated === null ? own : [repeated];
    const note =
      repeated === null ? null : el('p', { class: 'hint' }, `这天的都是 ${when(repeated.detectTime)} 那处噪声的重复`);
    const draw = () => fill(list, note, ...changes.map((change) => cardOf(data, change, draw)));
    draw();
    const kept = counts.changed + counts.filtered === 0 ? '这天没有变化' : '这天的变化已经清掉了，只留下次数';
    if (changes.length === 0) list.append(emptyState(kept));
    await markRead(data, changes);
  } catch (error) {
    list.replaceChildren(el('p', { class: 'status' }, errorMessage(error)));
  }
}

/** How a watch stands, in words, and the way to its settings. */
function watchLead(data: WindowData, id: string, watch: Watch, close: () => void): HTMLElement {
  const failure = watch.health?.lastFailure ?? FailureReason.UNSPECIFIED;
  const state =
    failure === FailureReason.UNSPECIFIED
      ? watchState(watch).label
      : failureText(failure, watch.health?.lastHttpStatus);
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
    watch === undefined ? null : readingRow(history, watch),
    heading(`${monthDay(history.days[day] ?? 0)} 的变化`),
    list,
  );
  void fillChanges(data, id, day, list);
}

/** One change with its diff, under its page's 28 days; the rest of that day is one click away. */
export function openChange(data: WindowData, change: Change): void {
  const { history, watches } = data;
  const id = watchIdOf(change.name);
  const watch = watches.get(id);
  const counts = daysOf(history, id);
  // -1: from before the days of the chart.
  const day = dayOf(history.days, ms(change.detectTime) ?? 0);
  const { changed, filtered } = counts[day] ?? NOTHING;
  const list = el('div', { class: 'list' });
  const draw = () => list.replaceChildren(cardOf(data, change, draw));
  draw();
  const opened: DetailWindow = show(
    undefined,
    change.watchDisplayName,
    watch === undefined ? null : watchLead(data, id, watch, () => opened.close()),
    changeColumns(history, counts, day, (next) => openPage(data, id, next, opened)),
    heading(`${when(change.detectTime)} 的变化`),
    list,
    changed + filtered > 1 &&
      el(
        'p',
        { class: 'more' },
        kitLink(`这天一共 ${String(changed + filtered)} 处`, () => openPage(data, id, day, opened)),
      ),
  );
  void markRead(data, [change]);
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

/** How many pages are checked how often. */
export function intervalsChart(watches: Iterable<Watch>): HTMLElement {
  const parts = intervalCounts([...watches]).map(([minutes, count]) => ({
    name: intervalText(minutes),
    value: count,
    text: `${String(count)} 个页面`,
  }));
  return parts.length === 0 ? emptyState('没有在盯的页面') : chartBox(bars({ label: '多久检查一次', parts }));
}

/** How many checks a day, and how often the pages are checked. */
export function openChecks({ history, watches }: WindowData): void {
  show(
    undefined,
    '每天检查多少次',
    sinceNote(history),
    checksChart(history, 180),
    heading('多久检查一次'),
    intervalsChart(watches.values()),
  );
}

/** The pages that cannot be read now, each with what went wrong. */
export function failingList(watches: Iterable<Watch>, pick: (id: string) => void): HTMLElement | null {
  const failing = [...watches].filter((watch) => healthGroup(watch) !== null);
  if (failing.length === 0) return null;
  return el(
    'ul',
    { class: 'pc-chart-rows' },
    ...failing.map((watch) =>
      rowButton(
        {
          name: watch.displayName,
          side: watchState(watch).label,
          text: failureText(watch.health?.lastFailure ?? FailureReason.UNSPECIFIED, watch.health?.lastHttpStatus),
        },
        () => pick(watchIdOf(watch.name)),
      ),
    ),
  );
}

/** Checks that read nothing: how many a day, the pages that fail now, and those that failed most. */
export function openFailures(data: WindowData): void {
  const { history, watches } = data;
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
    failingList(watches.values(), (id) => openPage(data, id, undefined, opened)) ?? emptyState('现在每个页面都能读到'),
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
