/**
 * The first screen (`/`): what Watch did, as charts. A line of facts, the five steps of a check with today's numbers,
 * which page changed when, the latest changes, the changes a day and how long a read takes. Hovering names a mark's
 * numbers; a click opens its window (windows.ts). Every change, by the time it was found, is on its own page (record.ts).
 */
import { bars, board, chartBox, columns, facts, legend, monthDay, panel, steps, timeline } from '@ziyixi/ui-charts';
import type { Step, TimelineLane, TimelineRun } from '@ziyixi/ui-charts';
import { el, emptyState, kitButton, kitLink } from '@ziyixi/ui-dom';
import { Change_State, type Change } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { Watch_PauseReason, Watch_State, type Watch } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import type { ServiceStatus } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import {
  averageSeconds,
  chartWatches,
  checkTotals,
  daysOf,
  dayTotals,
  endOfDays,
  intervalCounts,
  NOTHING,
  type DayCount,
  type History,
} from '../activity.ts';
import type { ViewContext } from '../app.ts';
import { changeText, intervalText, METHODS, relative, secondsText, watchIdOf } from '../format.ts';
import {
  CHANGED,
  countedSince,
  FILTERED,
  openChange,
  openChecks,
  openDay,
  openFailures,
  openMethod,
  openPage,
  rowButton,
  type WindowData,
} from './windows.ts';

/** What the first screen draws from. */
export interface OverviewData {
  readonly history: History;
  readonly watches: readonly Watch[];
  readonly service: ServiceStatus;
  /** The latest changes that no rule dropped, read or not, newest first. */
  readonly recent: readonly Change[];
}

const LANES = 11;
export const RECENT = 7;
const WEEK = 7;
const HOUR = 3_600_000;
/** Below this width the combined chart shows two weeks, so that its dots stay apart. */
const NARROW = 720;

const total = (values: readonly (number | null)[]) => values.reduce<number>((sum, value) => sum + (value ?? 0), 0);

function factLine({ history, service }: OverviewData, stopped: number): HTMLElement {
  const today = history.days.length - 1;
  const watched = service.activeWatchCount + service.brokenWatchCount;
  const checks = checkTotals(history, 'checks')[today] ?? null;
  return facts([
    { name: '在盯', value: `${String(watched)} 个页面` },
    ...(service.pausedWatchCount > 0 ? [{ name: '暂停', value: `${String(service.pausedWatchCount)} 个` }] : []),
    ...(checks === null ? [] : [{ name: '今天检查', value: `${checks.toLocaleString('en-US')} 次` }]),
    { name: '今天有变化', value: `${String(dayTotals(history)[today]?.changed ?? 0)} 处` },
    { name: '打不开', value: `${String(service.brokenWatchCount + stopped)} 个` },
  ]);
}

/** 每小时到每天: how often the pages are checked. */
function pace(watches: readonly Watch[]): string {
  const intervals = intervalCounts(watches).map(([minutes]) => intervalText(minutes));
  const [first] = intervals;
  if (first === undefined) return '没有在盯的页面';
  return intervals.length === 1 ? first : `${first}到${intervals.at(-1) ?? ''}`;
}

/** What became of today's tasks: written, waiting for the daily digest, or not taken by Tasks. */
function notifyStep({
  sentTaskCount,
  waitingChangeCount,
  unsentTaskCount,
}: ServiceStatus): Pick<Step, 'text' | 'state'> {
  if (unsentTaskCount > 0) return { text: `${String(unsentTaskCount)} 条没进 Tasks`, state: 'warn' };
  const parts = [
    ...(sentTaskCount > 0 ? [`Tasks ${String(sentTaskCount)} 条`] : []),
    ...(waitingChangeCount > 0 ? [`待发 ${String(waitingChangeCount)} 处`] : []),
  ];
  return { text: parts.join('，') || '由自动化建任务' };
}

function stepStrip(data: OverviewData, windows: WindowData, stopped: number): HTMLElement {
  const { service } = data;
  const today = data.history.days.length - 1;
  const { changed, filtered } = dayTotals(data.history)[today] ?? NOTHING;
  const watched = service.activeWatchCount + service.brokenWatchCount;
  const some = (count: number, text: string) => (count === 0 ? '今天没有' : text);
  const openToday = () => openDay(windows, today);
  const reading = service.browserQuotaExhausted
    ? '今日 JS 配额已用完'
    : watched > 0
      ? `${String(service.activeWatchCount)} / ${String(watched)} 正常`
      : '';
  const stoppedText = stopped > 0 ? `${String(stopped)} 个太久打不开，已停` : '';
  const items: Step[] = [
    { name: '检查', text: pace(data.watches), pick: () => openChecks(windows) },
    {
      name: '读取',
      text: [reading, stoppedText].filter(Boolean).join('，') || '没有在盯的页面',
      state: service.brokenWatchCount + stopped > 0 || service.browserQuotaExhausted ? 'warn' : 'ok',
      pick: () => openFailures(windows),
    },
    { name: '比较', text: some(changed + filtered, `今天 ${String(changed + filtered)} 处不同`), pick: openToday },
    { name: '过滤', text: some(filtered, `${String(filtered)} 处是噪声`), pick: openToday },
    { name: '通知', ...notifyStep(service), pick: openToday },
  ];
  return steps('一次检查经过的步骤', items);
}

/** A day's marks: a dot that grows with the changes, a diamond when the page could not be read. */
function dayRuns(name: string, count: DayCount, start: number, pick: () => void): TimelineRun[] {
  const rows = [
    ...(count.changed > 0 ? [{ name: CHANGED.name, value: `${String(count.changed)} 处` }] : []),
    ...(count.filtered > 0 ? [{ name: FILTERED.name, value: `${String(count.filtered)} 处` }] : []),
    ...(count.failed > 0 ? [{ name: '没读到', value: `${String(count.failed)} 次` }] : []),
  ];
  const tip = { title: `${name} ${monthDay(start)}`, rows };
  const at = (hour: number) => ({ from: start + hour * HOUR, to: start + hour * HOUR, tip, pick });
  const both = count.changed > 0 && count.broken > 0;
  return [
    ...(count.changed > 0 ? [{ ...at(both ? 7 : 12), size: Math.min(8, 3 + (count.changed - 1) * 1.6) }] : []),
    ...(count.broken > 0 ? [{ ...at(both ? 18 : 12), colour: 'warn', shape: 'diamond' } as const] : []),
  ];
}

function changesPanel(data: OverviewData, windows: WindowData): HTMLElement {
  const { history, watches } = data;
  const from = window.innerWidth < NARROW ? history.days.length - 2 * WEEK : 0;
  const shown = chartWatches(history, watches, LANES, from);
  const lanes = shown.map((watch): TimelineLane => {
    const id = watchIdOf(watch.name);
    const counts = daysOf(history, id);
    const changes = total(counts.slice(from).map((count) => count.changed));
    const runs = history.days.flatMap((start, day) =>
      day < from ? [] : dayRuns(watch.displayName, counts[day] ?? NOTHING, start, () => openPage(windows, id, day)),
    );
    return {
      name: watch.displayName,
      runs,
      note: changes === 0 ? '' : `${String(changes)} 处`,
      pick: () => openPage(windows, id),
    };
  });
  const changed = shown.filter((watch) =>
    daysOf(history, watchIdOf(watch.name)).some((count, day) => day >= from && count.changed + count.broken > 0),
  ).length;
  const since = history.countedFrom > from ? `；${countedSince(history, '打不开的')}` : '';
  return panel(
    {
      title: '谁在什么时候变过',
      note:
        changed === 0
          ? `最近 ${String(history.days.length - from)} 天没有变化${since}`
          : `最近有变化的 ${String(changed)} 个页面，点越大变得越多${since}`,
      span: 8,
      aside: legend([CHANGED, { name: '打不开', colour: 'warn' }]),
    },
    chartBox(
      timeline({
        label: '每个页面在哪天变过',
        from: history.days[from] ?? 0,
        to: endOfDays(history.days),
        lanes,
        laneHeight: 28,
      }),
    ),
  );
}

/** 3 处没读，1 处等着再确认: how the latest changes stand, or nothing. */
function recentNote({ newChangeCount, pendingChangeCount }: ServiceStatus): string {
  return [
    ...(newChangeCount > 0 ? [`${String(newChangeCount)} 处没读`] : []),
    ...(pendingChangeCount > 0 ? [`${String(pendingChangeCount)} 处等着再确认`] : []),
  ].join('，');
}

/** The latest changes; an unread one carries a dot. `toAll` goes to the page of every change (record.ts). */
export function recentPanel(data: OverviewData, windows: WindowData, toAll: () => void): HTMLElement {
  const note = recentNote(data.service);
  const rows = data.recent.slice(0, RECENT).map((change) =>
    rowButton(
      {
        name: change.watchDisplayName,
        side: relative(change.detectTime, windows.ctx.host.now()),
        text: changeText(change),
        unread: change.state === Change_State.CONFIRMED,
      },
      () => openChange(windows, change),
    ),
  );
  return panel(
    { title: '最近的变化', span: 4, ...(note === '' ? {} : { note }), aside: kitLink('全部变化', toAll) },
    rows.length === 0 ? emptyState('还没有变化') : el('ul', { class: 'pc-chart-rows' }, ...rows),
  );
}

function dailyPanel({ history }: OverviewData, windows: WindowData): HTMLElement {
  const totals = dayTotals(history);
  return panel(
    { title: '每天的变化', note: '真变化和被过滤的噪声', span: 6, aside: legend([CHANGED, FILTERED]) },
    chartBox(
      columns({
        label: '每天的变化',
        at: history.days.map(monthDay),
        series: [
          { ...CHANGED, values: totals.map((count) => count.changed) },
          { ...FILTERED, values: totals.map((count) => count.filtered) },
        ],
        height: 132,
        every: 3,
        pick: (day) => openDay(windows, day),
      }),
    ),
  );
}

function readsPanel({ history }: OverviewData, windows: WindowData): HTMLElement {
  const today = history.days.length - 1;
  const parts = history.reads
    .map((read) => ({
      read,
      seconds: averageSeconds(read, today - WEEK + 1, today),
      checks: total(read.checks.slice(-WEEK)),
    }))
    .filter((each) => each.checks > 0)
    .map(({ read, seconds, checks }) => ({
      name: METHODS[read.method] ?? '',
      value: seconds ?? 0,
      text: seconds === null ? '没有读到' : secondsText(seconds),
      sub: `${checks.toLocaleString('en-US')} 次`,
      pick: () => openMethod(windows, read.method),
    }));
  const short = history.countedFrom > today - WEEK + 1;
  return panel(
    { title: '读取要多久', note: short ? countedSince(history, '') : '过去 7 天，按读取方式平均', span: 6 },
    parts.length === 0 ? emptyState('还没有记录') : chartBox(bars({ label: '读取要多久', parts })),
  );
}

/** Nothing watched yet: the way to the first one. */
function noWatches(ctx: ViewContext): HTMLElement {
  const add = kitButton('添加', () => ctx.go('/new'), { kind: 'primary', size: 's' });
  return emptyState('还没有监视', '挑一个网页，它变了就告诉你。', add);
}

/** The first screen; `recent` stands apart so that reading a change repaints only that panel. */
export function overview(data: OverviewData, windows: WindowData, recent: HTMLElement): HTMLElement {
  const stopped = data.watches.filter(
    (watch) => watch.state === Watch_State.PAUSED && watch.pauseReason === Watch_PauseReason.BROKEN_TOO_LONG,
  ).length;
  if (data.watches.length === 0) return el('div', { class: 'overview' }, noWatches(windows.ctx));
  return el(
    'div',
    { class: 'overview' },
    factLine(data, stopped),
    stepStrip(data, windows, stopped),
    board(changesPanel(data, windows), recent),
    board(dailyPanel(data, windows), readsPanel(data, windows)),
  );
}
