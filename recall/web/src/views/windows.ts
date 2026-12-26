/**
 * What a click on 时间线's first screen opens (../../docs/design.md §8): one window, its chart first. An hour's sites
 * minute by minute, with ‹ › to the hours beside it, a day's 24 hours, a site's two weeks, each with the pages behind
 * it. A pick inside a window changes that window (`from`); a second one never opens. A page opens as itself
 * (`/pages/<id>`), which closes the window.
 */
import {
  bars,
  chartBox,
  columns,
  legend,
  openDetail,
  seriesColour,
  timeline,
  type ColumnSeries,
  type DetailWindow,
  type TimelineLane,
} from '@ziyixi/ui-charts';
import { el, emptyState, fill, kitIcon, kitIconButton, kitLink, type Child } from '@ziyixi/ui-dom';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { SortOrder } from '@ziyixi/proto/recall/ui/v1/recall_ui_service_pb';
import { dailySeconds, daySeconds, hourlySeconds, siteSeconds, type Focus, type History } from '../activity.ts';
import { api } from '../api.ts';
import type { ViewContext } from '../app.ts';
import { addDays, dayKey, dayStart, hourStart } from '../day.ts';
import { clock, dayTitle, duration, ms, shortWhen } from '../format.ts';
import { EMPTY_SEARCH, toUrl } from '../query.ts';
import { daySpans, unionSeconds, type Span } from '../sessions.ts';
import { loadInto } from './common.ts';
import { titleOf, visitsBetween } from './timeline.ts';

export type WindowChoice =
  | { kind: 'day'; day: string }
  | { kind: 'hour'; day: string; hour: number }
  | { kind: 'site'; site: string; day: string | null };

export interface WindowData {
  readonly ctx: ViewContext;
  readonly scrollTop?: number;
  readonly history: History;
}

/** Rows of a window's list at most: the day and 查找 have the rest. */
const ROWS = 12;
/** Sites with a line of their own in an hour. */
const LANES = 10;
/** Devices with a colour of their own; the rest are 其他设备. */
const DEVICES = 3;
const HOUR_SECONDS = 3600;

/** Each pick gets one entry and one window. Popstate restores an existing entry without pushing it again. */
function show(
  { ctx, scrollTop }: WindowData,
  from: DetailWindow | undefined,
  choice: WindowChoice,
  title: string,
  ...body: Child[]
): DetailWindow {
  if (from || scrollTop === undefined) ctx.windows.push(choice);
  if (from) {
    from.show(title, ...body);
    return from;
  }
  let leaving = false;
  const closeRoute = () => {
    if (!leaving) ctx.windows.close();
  };
  const opened = openDetail({ title, buttonsOnly: false, closeRoute }, ...body);
  ctx.onLeave(() => {
    leaving = true;
    opened.close();
  });
  if (scrollTop) {
    const dialog = document.querySelector<HTMLDialogElement>('dialog[open]');
    if (dialog) dialog.scrollTop = scrollTop;
  }
  return opened;
}

/** Lists arrive after the window. Once attached they make its old scroll position reachable. */
function restoreList(body: HTMLElement, scrollTop: number | undefined): void {
  const dialog = body.closest('dialog');
  if (dialog && scrollTop) dialog.scrollTop = scrollTop;
}

const lead = (...text: Child[]) => el('p', { class: 'pc-detail-lead' }, ...text);
const heading = (text: string) => el('h3', {}, text);

/** `10/9`. */
export function shortDay(day: string): string {
  const [, month, date] = day.split('-');
  return `${String(Number(month))}/${String(Number(date))}`;
}

export interface PageRow {
  readonly href: string;
  readonly name: string;
  readonly side: string;
  readonly text?: string;
}

/** A page in a list: its title, a quieter word at its right and a line under it; it opens the page. */
export function pageRow(ctx: ViewContext, { href, name, side, text }: PageRow): HTMLElement {
  const link = el(
    'a',
    { href, class: 'pc-chart-row' },
    el(
      'span',
      { class: 'pc-chart-row-line' },
      el('span', { class: 'pc-chart-row-name' }, name),
      el('span', { class: 'pc-chart-row-sub' }, side),
    ),
    text === undefined ? null : el('span', { class: 'pc-chart-row-sub' }, text),
  );
  link.addEventListener('click', (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    void ctx.go(href);
  });
  return el('li', {}, link);
}

export const rows = (...items: Child[]) => el('ul', { class: 'pc-chart-rows' }, ...items);

/** The devices as series of hours or days: the most used by name, the rest together. */
export function deviceSeries(
  { devices }: History,
  valuesOf: (seconds: readonly number[]) => (number | null)[],
  unit: number,
): ColumnSeries[] {
  const rest = devices.slice(DEVICES);
  const shown: Focus[] = devices.slice(0, DEVICES);
  if (rest.length > 0)
    shown.push({
      name: '其他设备',
      seconds: (rest[0]?.seconds ?? []).map((_, i) => rest.reduce((sum, each) => sum + (each.seconds[i] ?? 0), 0)),
    });
  return shown.map(({ name, seconds }, index) => ({
    name,
    values: valuesOf(seconds).map((value) => (value === null ? null : value / unit)),
    colour: seriesColour(index),
  }));
}

export function deviceLegend(series: readonly ColumnSeries[]): HTMLElement | null {
  return series.length < 2 ? null : legend(series.map(({ name, colour }) => ({ name, colour: colour ?? 1 })));
}

/** Hours as the charts say them: `2 小时 5 分`. */
export const hoursText = (hours: number) => (hours === 0 ? '0' : duration(hours * HOUR_SECONDS));

const pagesIn = (spans: readonly Span[]) => {
  const pages = new Map<string, Span[]>();
  for (const span of spans) pages.set(span.page, [...(pages.get(span.page) ?? []), span]);
  return [...pages.values()]
    .map((own) => ({ last: own[own.length - 1], seconds: unionSeconds(own) }))
    .flatMap(({ last, seconds }) => (last === undefined ? [] : [{ last, seconds }]))
    .sort((a, b) => b.seconds - a.seconds);
};

/** Who had the focus when: a line per site, the longest first. */
function hourLanes(spans: readonly Span[], pick: (site: string) => void): TimelineLane[] {
  const sites = new Map<string, Span[]>();
  for (const span of spans) sites.set(span.site, [...(sites.get(span.site) ?? []), span]);
  return [...sites]
    .map(([site, own]) => ({ site, own, seconds: unionSeconds(own) }))
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, LANES)
    .map(({ site, own, seconds }) => ({
      name: site,
      note: duration(seconds),
      pick: () => pick(site),
      runs: own.map((span) => ({
        from: span.start,
        to: span.end,
        tip: {
          title: titleOf(span.title, span.url),
          rows: [
            { name: `${clock(span.start)}–${clock(span.end)}`, value: duration((span.end - span.start) / 1000) },
            ...(span.deviceLabel === '' ? [] : [{ name: '设备', value: span.deviceLabel }]),
          ],
        },
        pick: () => pick(site),
      })),
    }));
}

/** One hour of a day, minute by minute, and its pages. `turned`: ‹ or › of the hour beside it led here. */
export function openHour(
  data: WindowData,
  day: string,
  hour: number,
  from?: DetailWindow,
  turned?: { readonly back: boolean; readonly height: number },
): void {
  const { ctx, history } = data;
  const [start, end] = [hourStart(day, hour), hourStart(day, hour + 1)];
  const body = el('div', { class: 'window-part' });
  const read = lead();
  const turn = (at: number, back: boolean) =>
    openHour(data, dayKey(at), new Date(at).getHours(), opened, { back, height: body.offsetHeight });
  const previous = kitIconButton(kitIcon('chevronLeft'), '前一小时', () => turn(start - 1, true), {
    disabled: history.since === null || start <= history.since,
  });
  const next = kitIconButton(kitIcon('chevronRight'), '后一小时', () => turn(end, false), {
    disabled: end > history.now,
  });
  const opened: DetailWindow = show(
    data,
    from,
    { kind: 'hour', day, hour },
    `${dayTitle(start, history.now)} ${clock(start)}–${clock(end)}`,
    el('div', { class: 'hour-turn' }, read, el('div', { class: 'pc-pager' }, previous, next)),
    body,
  );
  if (turned) {
    // The window never gets lower as it turns, so ‹ and › stay where they were pressed.
    body.style.minHeight = `${String(turned.height)}px`;
    const [pressed, other] = turned.back ? [previous, next] : [next, previous];
    (pressed.disabled ? other : pressed).focus({ preventScroll: true });
  }
  void loadInto(body, 4, async (box) => {
    const spans = daySpans(await visitsBetween(start, end, ''), start, end);
    if (spans.length === 0) {
      fill(box, emptyState('这一小时没有记录'));
      return;
    }
    const pages = pagesIn(spans);
    const more = pages.length - ROWS;
    const sites = new Set(spans.map((span) => span.site)).size;
    const lanes = hourLanes(spans, (site) => openSite(data, site, day, opened));
    read.textContent = `看了 ${duration(unionSeconds(spans))}，${String(sites)} 个网站，${String(pages.length)} 个页面`;
    fill(
      box,
      chartBox(timeline({ label: '这一小时在看什么', from: start, to: end, lanes, laneHeight: 28 })),
      sites > LANES ? el('p', { class: 'hint' }, `图里是看得最久的 ${String(LANES)} 个网站`) : null,
      heading(more > 0 ? `看得最久的 ${String(ROWS)} 页` : '看过的页面'),
      rows(
        ...pages.slice(0, ROWS).map(({ last, seconds }) =>
          pageRow(ctx, {
            href: `/pages/${last.page}`,
            name: titleOf(last.title, last.url),
            side: duration(seconds),
            text: last.site,
          }),
        ),
      ),
      kitLink(
        more > 0 ? `还有 ${String(more)} 页，打开这一天` : '打开这一天',
        () => void ctx.go(`/day/${day}?hour=${String(hour)}`),
      ),
    );
  }).then(() => restoreList(body, from ? undefined : data.scrollTop));
}

/** A day's 24 hours by device and the sites of that day. */
export function openDay(data: WindowData, day: string, from?: DetailWindow): void {
  const { ctx, history } = data;
  const seconds = daySeconds(history, day);
  const title = dayTitle(dayStart(day), history.now);
  if (seconds === null || seconds === 0) {
    show(data, from, { kind: 'day', day }, title, emptyState('这天没有记录'));
    return;
  }
  const series = deviceSeries(history, (own) => hourlySeconds(history, day, own), HOUR_SECONDS);
  const sites = siteSeconds(history, [day]);
  const opened: DetailWindow = show(
    data,
    from,
    { kind: 'day', day },
    title,
    lead(`看了 ${duration(seconds)}`),
    deviceLegend(series),
    chartBox(
      columns({
        label: '这天的每个小时',
        at: Array.from({ length: 24 }, (_, hour) => `${String(hour)} 点`),
        series,
        height: 180,
        every: 3,
        format: hoursText,
        pick: (hour) => openHour(data, day, hour, opened),
      }),
    ),
    heading('看得最久的网站'),
    chartBox(
      bars({
        label: '这天看得最久的网站',
        columns: 2,
        parts: sites.slice(0, ROWS).map((each) => ({
          name: each.site,
          value: each.seconds,
          text: duration(each.seconds),
          pick: () => openSite(data, each.site, day, opened),
        })),
      }),
    ),
    sites.length > ROWS ? el('p', { class: 'hint' }, `图里是看得最久的 ${String(ROWS)} 个网站`) : null,
    kitLink('打开这一天', () => void ctx.go(`/day/${day}`)),
  );
}

/** The pages of `site` read on `day`, or over the two weeks: the latest ten, and the way to all of them. */
function sitePages(
  { ctx, history }: WindowData,
  site: string,
  day: string | null,
  scrollTop: number | undefined,
): HTMLElement {
  const box = el('div', { class: 'window-part' });
  const [first, last] = day === null ? [history.days[0] ?? '', history.days.at(-1) ?? ''] : [day, day];
  const [after, before] = [first, addDays(last, 1)];
  void loadInto(box, 3, async (target) => {
    const { results, nextPageToken } = await api.searchPages({
      site,
      exactSite: true,
      startTime: timestampFromMs(dayStart(after)),
      endTime: timestampFromMs(dayStart(before)),
      sortOrder: SortOrder.RECENT,
    });
    if (results.length === 0) {
      fill(target, emptyState(day === null ? '这两周没有看过' : '这天没有看过'));
      return;
    }
    const all = toUrl({ ...EMPTY_SEARCH, site, exactSite: true, ...(day === null ? {} : { after, before }) });
    fill(
      target,
      rows(
        ...results.map((result) =>
          pageRow(ctx, {
            href: `/${result.page}`,
            name: titleOf(result.title, result.url),
            side: duration(result.focusSeconds),
            text: shortWhen(ms(result.lastVisitTime) ?? 0, history.now),
          }),
        ),
      ),
      kitLink(nextPageToken === '' && day !== null ? '在查找里看' : '在查找里看全部', () => void ctx.go(all)),
    );
  }).then(() => restoreList(box, scrollTop));
  return box;
}

/** A site's two weeks, and its pages: those of `day`, or the latest. */
export function openSite(data: WindowData, site: string, day: string | null, from?: DetailWindow): void {
  const { history } = data;
  // An hour's window names every site; the two weeks are kept for the most read ones.
  const own = history.sites.find((each) => each.name === site);
  const daily = own === undefined ? null : dailySeconds(history, own.seconds);
  const total = (daily ?? []).reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const selected = day === null ? undefined : history.days.indexOf(day);
  const opened: DetailWindow = show(
    data,
    from,
    { kind: 'site', site, day },
    site,
    daily !== null && lead(`这两周看了 ${duration(total)}`),
    daily !== null &&
      chartBox(
        columns({
          label: '每天看多久',
          at: history.days.map(shortDay),
          series: [{ name: site, values: daily.map((value) => (value === null ? null : value / HOUR_SECONDS)) }],
          height: 150,
          format: hoursText,
          ...(selected === undefined ? {} : { selected }),
          pick: (index) => openSite(data, site, history.days[index] ?? null, opened),
        }),
      ),
    heading(day === null ? '最近看过的页面' : `${shortDay(day)} 看过的页面`),
    sitePages(data, site, day, from ? undefined : data.scrollTop),
  );
}
