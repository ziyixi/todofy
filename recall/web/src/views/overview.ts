/**
 * The first screen (`/`, ../../docs/design.md §8): when the owner read, as charts. A line of facts, the search box,
 * the week's hours, the sites read longest, how long each day on which device, and the latest pages. Hovering names a
 * mark's numbers; a click opens its window (windows.ts). Today's diary stays under it (timeline.ts).
 */
import { bars, board, chartBox, columns, facts, heat, panel, type Fact } from '@ziyixi/ui-charts';
import { el, emptyState, fill, kitLink, textField } from '@ziyixi/ui-dom';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import type { ServiceStatus } from '@ziyixi/proto/recall/ui/v1/status_pb';
import {
  countedFrom,
  dailySeconds,
  daySeconds,
  historyOf,
  historyStart,
  hourlySeconds,
  recentPages,
  siteSeconds,
  WEEK,
  type History,
} from '../activity.ts';
import { api } from '../api.ts';
import type { ViewContext } from '../app.ts';
import { dayKey, dayStart } from '../day.ts';
import { clock, count, dateText, duration, ms, shortWhen } from '../format.ts';
import { archiveProgress, behindText } from '../health.ts';
import { EMPTY_SEARCH, takeOperators, toUrl } from '../query.ts';
import { loadInto } from './common.ts';
import { renderTimeline, titleOf } from './timeline.ts';
import {
  deviceLegend,
  deviceSeries,
  hoursText,
  openDay,
  openHour,
  openSite,
  pageRow,
  rows,
  shortDay,
  type WindowData,
} from './windows.ts';

const DAY = 86_400_000;
const MINUTE_SECONDS = 60;
const HOUR_SECONDS = 3600;
const SITES = 7;
const RECENT = 4;
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** How far the copy in Dropbox is: the time of its last file says nothing of the ones that wait. */
function archiveText({ dropboxBackup: backup }: ServiceStatus): string {
  if (backup?.connected !== true) return '还没有';
  const waiting = backup.pendingCount === 0 ? '已全部备份' : `待备份 ${behindText(backup.pendingCount)}`;
  return archiveProgress(backup.errorCode) ?? waiting;
}

function factLine(history: History, status: ServiceStatus | null): HTMLElement {
  const { now } = history;
  const items: Fact[] = [{ name: '今天', value: duration(daySeconds(history, dayKey(now)) ?? 0) }];
  if (status === null) return facts(items);
  const first = ms(status.firstVisitTime);
  const heard = status.devices.filter((device) => now - (ms(device.lastHeartbeatTime) ?? 0) < DAY).length;
  return facts([
    ...items,
    { name: '一共', value: `${count(status.pageCount)} 页` },
    ...(first === null ? [] : [{ name: '最早', value: dateText(first, now) }]),
    { name: '一天内连过', value: `${String(heard)} 台设备` },
    { name: '归档', value: archiveText(status) },
  ]);
}

/** The box that opens 查找 with what was typed, its operators already filters. */
function searchBox(ctx: ViewContext, now: number): HTMLElement {
  const box = el('input', {
    type: 'search',
    placeholder: '搜看过的页面，按回车',
    'aria-label': '搜看过的页面',
    autocomplete: 'off',
    enterkeyhint: 'search',
    spellcheck: 'false',
  });
  const form = el('form', { class: 'search-form', role: 'search' }, textField(box, { icon: 'search' }));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const { state, text } = takeOperators(box.value, EMPTY_SEARCH, true, dayKey(now));
    void ctx.go(toUrl({ ...state, q: text.trim() }));
  });
  return form;
}

function hoursPanel(data: WindowData): HTMLElement {
  const { history } = data;
  const week = history.days.slice(-WEEK);
  const total = week.reduce((sum, day) => sum + (daySeconds(history, day) ?? 0), 0);
  return panel(
    {
      title: '这一周都在什么时候看',
      note: '颜色越深，那一小时看得越久',
      span: 8,
      aside: el('span', { class: 'meta' }, `合计 ${duration(total)}`),
    },
    chartBox(
      heat({
        label: '这一周每个小时看了多久',
        rows: week.map((day) => `${shortDay(day)} ${WEEKDAYS[new Date(dayStart(day)).getDay()] ?? ''}`),
        columns: Array.from({ length: 24 }, (_, hour) => `${String(hour)} 点`),
        values: week.map((day) =>
          hourlySeconds(history, day).map((value) => (value === null ? null : value / MINUTE_SECONDS)),
        ),
        height: 282,
        format: (minutes) => (minutes === 0 ? '没有看' : duration(minutes * MINUTE_SECONDS)),
        pick: (row, hour) => openHour(data, week[row] ?? dayKey(history.now), hour),
      }),
    ),
  );
}

function sitesPanel(data: WindowData): HTMLElement {
  const sites = siteSeconds(data.history, data.history.days.slice(-WEEK)).slice(0, SITES);
  return panel(
    { title: '看得最久的网站', note: '这一周', span: 4 },
    sites.length === 0
      ? emptyState('这一周没有记录')
      : chartBox(
          bars({
            label: '这一周看得最久的网站',
            parts: sites.map(({ site, seconds }) => ({
              name: site,
              value: seconds,
              text: duration(seconds),
              pick: () => openSite(data, site, null),
            })),
          }),
        ),
  );
}

function daysPanel(data: WindowData): HTMLElement {
  const { history } = data;
  const series = deviceSeries(history, (seconds) => dailySeconds(history, seconds), HOUR_SECONDS);
  const since = countedFrom(history);
  return panel(
    {
      title: '每天看多久',
      note: since === null ? '按设备' : `按设备，从 ${shortDay(since)} 开始记录`,
      span: 6,
      aside: deviceLegend(series),
    },
    chartBox(
      columns({
        label: '每天看多久',
        at: history.days.map(shortDay),
        series,
        height: 160,
        format: hoursText,
        pick: (index) => openDay(data, history.days[index] ?? dayKey(history.now)),
      }),
    ),
  );
}

function recentPanel({ ctx, history }: WindowData): HTMLElement {
  const pages = recentPages(history, RECENT);
  const today = dayKey(history.now);
  const when = (at: number) => (dayKey(at) === today ? clock(at) : shortWhen(at, history.now));
  return panel(
    { title: '最近看过', span: 6, aside: kitLink('今天的时间线', () => void ctx.go(`/day/${today}`)) },
    pages.length === 0
      ? emptyState('这两周没有记录')
      : rows(
          ...pages.map((visit) =>
            pageRow(ctx, {
              href: `/${visit.name.split('/visits/')[0] ?? ''}`,
              name: titleOf(visit.title, visit.url),
              side: `${when(ms(visit.startTime) ?? 0)}，${duration(visit.focusSeconds)}`,
              text: visit.site,
            }),
          ),
        ),
  );
}

/** `?site=<host>` opens a site's window over the first screen. */
function askedWindow(data: WindowData): void {
  const detail = data.ctx.windows.restored();
  if (detail) {
    const { choice, scrollTop } = detail;
    const saved = { ...data, scrollTop };
    if (choice.kind === 'day') openDay(saved, choice.day);
    else if (choice.kind === 'hour') openHour(saved, choice.day, choice.hour);
    else openSite(saved, choice.site, choice.day);
    return;
  }
  const site = new URLSearchParams(window.location.search).get('site');
  if (site !== null && data.history.sites.some(({ name }) => name === site)) openSite(data, site, null);
}

/** The charts, with today's diary under them; either stands without the other. */
export async function renderOverview(ctx: ViewContext): Promise<void> {
  const now = ctx.host.now();
  const box = el('div', { class: 'overview' });
  const diary = renderTimeline(ctx, null, box);
  await loadInto(box, 6, async (target) => {
    const [status, activity] = await Promise.all([
      ctx.status().catch(() => null),
      api.getActivity({ name: 'activity', startTime: timestampFromMs(historyStart(now)) }),
    ]);
    const data: WindowData = { ctx, history: historyOf(activity, now) };
    // Before the first visit the diary says where to start.
    if (data.history.since === null) {
      fill(target);
      return;
    }
    fill(
      target,
      factLine(data.history, status),
      searchBox(ctx, now),
      board(hoursPanel(data), sitesPanel(data)),
      board(daysPanel(data), recentPanel(data)),
    );
    if (target.isConnected) askedWindow(data);
  });
  await diary;
}
