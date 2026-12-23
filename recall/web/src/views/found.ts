/**
 * What 查找 shows of a search (../../docs/design.md §8): its results, each one link with its site's badge, title,
 * address, snippet and how long it was read; and beside them when these pages were read and on which sites. A column or
 * a site is one click from narrowing the search to it. Page titles, addresses and texts stand only as text.
 */
import type { SearchResult, SearchSummary } from '@ziyixi/proto/recall/ui/v1/page_pb';
import { bars, chartBox, clock as hourText, columns, monthDay, panel, spanWords, type Colour } from '@ziyixi/ui-charts';
import { el } from '@ziyixi/ui-dom';
import type { ViewContext } from '../app.ts';
import { siteBadge } from '../components.ts';
import { dayStart } from '../day.ts';
import { clock, count, dayTitle, duration, ms, shortWhen } from '../format.ts';
import { byDay, foundTimes, shownUrl, type FoundTimes } from '../found.ts';
import { highlightWords, marked } from '../marks.ts';
import { hasWords, type SearchState } from '../query.ts';
import { siteSlots } from '../sessions.ts';
import { titleOf } from './timeline.ts';

/** A search's answer so far. */
export interface Shown {
  readonly asked: SearchState;
  readonly results: readonly SearchResult[];
  readonly summary: SearchSummary | null;
  readonly next: string;
  readonly capped: boolean;
}

/** The searched days a click on a chart sets, or the site. */
export type Narrow = Partial<Pick<SearchState, 'after' | 'before' | 'site' | 'exactSite'>>;

const OTHERS = '其他网站';
const UNITS = { hour: '每小时', day: '每天', week: '每周', month: '每月' } as const;

/** The colour slots of the sites the charts name, the same as their badges; any other site is muted. */
function slotsOf(summary: SearchSummary | null): ReadonlyMap<string, number> {
  const named = summary?.sites.filter(({ site }) => site !== '') ?? [];
  return siteSlots(new Map(named.map((site) => [site.site, site.resultCount * 1e6 + site.focusSeconds])));
}

const colourOf = (slot: number | undefined): Colour =>
  slot === undefined || slot === 0 ? 'neutral' : (slot as Colour);

/** 1/3; 1 月, and the year where it begins. */
function footText({ unit, bins }: FoundTimes, index: number): string {
  const at = bins[index]?.from ?? 0;
  if (unit === 'hour') return hourText(at);
  if (unit !== 'month') return monthDay(at);
  const date = new Date(at);
  return date.getMonth() === 0 ? String(date.getFullYear()) : `${String(date.getMonth() + 1)} 月`;
}

function timesPanel(shown: Shown, slots: ReadonlyMap<string, number>, now: number, narrow: (to: Narrow) => void) {
  const { summary, asked } = shown;
  const times = summary === null ? null : foundTimes(summary, asked, now);
  if (summary === null || times === null) return null;
  const { bins, counts, unit } = times;
  const narrows = bins.length > 1 && unit !== 'hour';
  return panel(
    {
      title: '最近一次是什么时候看的',
      note: UNITS[unit] + '按页统计。每页只算最近一次' + (narrows ? '，点柱子看这段时间看过的所有页面' : ''),
    },
    chartBox(
      columns({
        label: '每个页面最近一次访问的时间',
        at: bins.map((_, index) => footText(times, index)),
        title: (index) => spanWords([bins[index]?.from ?? 0, bins[index]?.to ?? 0]),
        series: summary.sites.map(({ site }, index) => ({
          name: site === '' ? OTHERS : site,
          values: counts[index] ?? [],
          colour: colourOf(slots.get(site)),
        })),
        height: 112,
        every: Math.max(1, Math.ceil(bins.length / 7)),
        ...(narrows
          ? { pick: (index: number) => narrow({ after: bins[index]?.after ?? '', before: bins[index]?.before ?? '' }) }
          : {}),
      }),
    ),
  );
}

function sitesPanel({ summary }: Shown, slots: ReadonlyMap<string, number>, narrow: (to: Narrow) => void) {
  if (summary === null || summary.sites.length === 0) return null;
  const parts = summary.sites.map(({ site, resultCount, focusSeconds }) => ({
    name: site === '' ? OTHERS : site,
    value: resultCount,
    text: `${count(resultCount)} 页`,
    sub: duration(focusSeconds),
    colour: colourOf(slots.get(site)),
    ...(site === '' ? {} : { pick: () => narrow({ site, exactSite: true }) }),
  }));
  return panel(
    { title: '在哪些网站', note: '点一个只看它' },
    chartBox(bars({ label: '这些页面在哪些网站', parts, dots: true })),
  );
}

/** The two charts beside the results; none for a search that found nothing. */
export function foundCharts(shown: Shown, now: number, narrow: (to: Narrow) => void): (HTMLElement | null)[] {
  const slots = slotsOf(shown.summary);
  return [timesPanel(shown, slots, now, narrow), sitesPanel(shown, slots, narrow)];
}

/** 37 个结果, 200+ past what a search reaches; without a summary (an older answer) what is shown so far. */
export function countText({ summary, results, next }: Shown, most: number): string {
  const total = summary?.resultCount ?? results.length;
  const more = summary === null ? next !== '' : total >= most;
  return `${count(total)}${more ? '+' : ''}`;
}

interface RowOptions {
  readonly ctx: ViewContext;
  readonly asked: SearchState;
  readonly words: readonly string[];
  readonly slots: ReadonlyMap<string, number>;
  /** The longest focus among the results: a full bar. */
  readonly longest: number;
  /** Under its day a result says only the hour. */
  readonly grouped: boolean;
}

/** One result: its site's badge, its title, address and snippet with the query's words marked, and how it was read. */
function resultRow(result: SearchResult, { ctx, asked, words, slots, longest, grouped }: RowOptions): HTMLLIElement {
  const id = result.page.replace(/^pages\//, '');
  const href = hasWords(asked) ? `/pages/${id}?q=${encodeURIComponent(asked.q.trim())}` : `/pages/${id}`;
  const last = ms(result.lastVisitTime);
  const when = last === null ? '' : grouped ? clock(last) : shortWhen(last, ctx.host.now());
  const visits = result.visitCount > 1 ? ` · ${count(result.visitCount)} 次` : '';
  const snippet = el(
    'span',
    { class: 'snippet' },
    ...result.snippet.map((part) =>
      part.highlighted ? el('mark', {}, part.text) : document.createTextNode(part.text),
    ),
  );
  const bar = el('span', { class: 'result-bar', 'aria-hidden': 'true' }, el('i', {}));
  bar.style.setProperty('--fill', `${String(Math.max(2, (result.focusSeconds / Math.max(1, longest)) * 100))}%`);
  const link = el(
    'a',
    { class: 'result-link', href },
    siteBadge(result.site, slots.get(result.site) ?? 0),
    el(
      'span',
      { class: 'result-main' },
      el('span', { class: 'result-title' }, ...marked(titleOf(result.title, result.url), words)),
      el('span', { class: 'result-url' }, ...marked(shownUrl(result.url), words)),
      result.snippet.length === 0 ? null : snippet,
    ),
    el(
      'span',
      { class: 'result-side' },
      when === '' ? null : el('span', { class: 'result-when' }, when),
      el('span', { class: 'result-read' }, `看了 ${duration(result.focusSeconds)}${visits}`),
      bar,
    ),
  );
  link.addEventListener('click', (event) => {
    event.preventDefault();
    void ctx.go(href);
  });
  return el('li', { class: 'result' }, link);
}

/** The results in one card: by day when the newest stand first, in one run when the best do. */
export function foundList(ctx: ViewContext, shown: Shown): HTMLElement {
  const { asked, results, summary } = shown;
  const grouped = asked.recent || !hasWords(asked);
  const options: RowOptions = {
    ctx,
    asked,
    words: highlightWords(asked.q),
    slots: slotsOf(summary),
    longest: Math.max(...results.map((result) => result.focusSeconds)),
    grouped,
  };
  const list = (own: readonly SearchResult[]) =>
    el('ul', { class: 'results', 'aria-label': '结果' }, ...own.map((result) => resultRow(result, options)));
  if (!grouped) return el('div', { class: 'found' }, list(results));
  const now = ctx.host.now();
  return el(
    'div',
    { class: 'found' },
    ...byDay(results).map(([day, own]) =>
      el('section', {}, day !== '' && el('h2', {}, dayTitle(dayStart(day), now)), list(own)),
    ),
  );
}
