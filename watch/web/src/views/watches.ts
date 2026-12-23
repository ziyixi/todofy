/**
 * The watches (`/watches`), newest first, each with its health in one line: its state, its last check (or what failed:
 * never "no change" for a failure), its new changes, and "立即检查". A search box filters by name and URL (ListWatches'
 * AIP-160 filter, the text as one quoted literal). Under each its changes a day (GetActivity, read once); a day opens
 * that watch's window.
 */
import { chartBox, columns, monthDay } from '@ziyixi/ui-charts';
import { quoteLiteral } from '@ziyixi/proto/filter';
import { WatchHealth_Outcome, Watch_Fetcher, type Watch } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { daysOf, historyOf, type History } from '../activity.ts';
import { api, errorMessage, listAllWatches } from '../api.ts';
import { CheckNow } from '../check-now.ts';
import { el, emptyState, textField } from '@ziyixi/ui-dom';
import { failureText, hostOf, relative, watchIdOf, watchState } from '../format.ts';
import type { ViewContext } from '../app.ts';
import { blockNow, blockOf } from './block.ts';
import { CHANGED, FILTERED, openPage } from './windows.ts';

/** What a check that could read the page found. */
const FOUND: Partial<Record<WatchHealth_Outcome, string>> = {
  [WatchHealth_Outcome.CHANGED]: '有变化',
  [WatchHealth_Outcome.FILTERED]: '只有噪声',
  [WatchHealth_Outcome.NOT_MODIFIED]: '未修改（304）',
};

/** A watch's last check in words. */
export function lastCheck(watch: Watch, now: number): string {
  const health = watch.health;
  if (health?.lastCheckTime === undefined) return '尚未检查';
  if (health.lastOutcome === WatchHealth_Outcome.UNSPECIFIED)
    return `${blockOf(watch) === null ? '换了要读的' : '换了一块'}，等下一次检查`;
  if (health.lastOutcome === WatchHealth_Outcome.FAILED)
    return `${relative(health.lastCheckTime, now)}：${failureText(health.lastFailure, health.lastHttpStatus)}`;
  const subject = watch.fetcher === Watch_Fetcher.BROWSER ? '正文比较' : '检查';
  return `${relative(health.lastCheckTime, now)}${subject}：${FOUND[health.lastOutcome] ?? '无变化'}`;
}

/** The watch's changes, day by day, as a strip without an axis; null: it had none. */
function changeStrip(history: History, id: string, pick: (day: number) => void): HTMLElement | null {
  const counts = daysOf(history, id);
  if (counts.every((count) => count.changed + count.filtered === 0)) return null;
  return chartBox(
    columns({
      label: '每天的变化',
      at: history.days.map(monthDay),
      series: [
        { ...CHANGED, values: counts.map((count) => count.changed) },
        { ...FILTERED, values: counts.map((count) => count.filtered) },
      ],
      height: 34,
      max: Math.max(4, ...counts.map((count) => count.changed + count.filtered)),
      axis: false,
      pick,
    }),
  );
}

/** A watch as a card; `strip` is its chart, where the page has one. */
function watchRow(ctx: ViewContext, watch: Watch, checks: CheckNow, strip: HTMLElement | null): HTMLElement {
  const id = watchIdOf(watch.name);
  const state = watchState(watch);
  const block = blockOf(watch);
  const name = el('a', { href: `/watches/${id}`, class: 'watch-name' }, watch.displayName);
  name.addEventListener('click', (event) => {
    event.preventDefault();
    ctx.go(`/watches/${id}`);
  });
  return el(
    'article',
    { class: 'pc-card watch', 'data-pad': true, 'data-watch': id },
    el(
      'div',
      { class: 'pc-card-head' },
      name,
      el('span', { class: 'pc-card-meta' }, el('span', { class: `chip ${state.tone}` }, state.label)),
    ),
    block === null ? null : blockNow(watch, block, true),
    el('p', { class: 'muted' }, hostOf(watch.uri)),
    el('p', { class: 'health' }, lastCheck(watch, ctx.host.now())),
    watch.health?.pendingConfirmation === true ? el('p', { class: 'hint' }, '有变化等待确认') : null,
    strip,
    el(
      'div',
      { class: 'actions' },
      watch.newChangeCount > 0 ? el('span', { class: 'chip new' }, `${String(watch.newChangeCount)} 个新变化`) : null,
      checks.button(watch),
    ),
  );
}

export async function renderWatches(ctx: ViewContext): Promise<void> {
  const search = el('input', {
    type: 'search',
    placeholder: '按名称或网址筛选',
    'aria-label': '筛选监视',
    autocomplete: 'off',
  });
  const saved = (window.history.state as { scrollY?: unknown } | null)?.scrollY;
  search.value = new URLSearchParams(window.location.search).get('q') ?? '';
  const list = el('section', { class: 'list cards', 'aria-label': '监视' });
  // 添加 is the app bar's action (app.ts), on every page.
  ctx.main.replaceChildren(el('h1', { class: 'visually-hidden' }, '监视'), textField(search, { icon: 'search' }), list);
  // Without the charts the list is whole: a failed read of them only leaves them out.
  const activity = api.getActivity({ name: 'activity' }).then(
    (answer) => historyOf(answer, ctx.host.now()),
    () => null,
  );
  const checks = new CheckNow({ host: ctx.host, shown: () => list.isConnected, redraw: () => void load() });
  let loads = 0;
  const load = async () => {
    const number = ++loads;
    try {
      const text = search.value.trim();
      const [watches, history] = await Promise.all([listAllWatches(text === '' ? '' : quoteLiteral(text)), activity]);
      // A slow answer to what the box said before.
      if (number !== loads) return;
      const byId = new Map(watches.map((watch) => [watchIdOf(watch.name), watch]));
      const stripOf = (id: string) =>
        history === null
          ? null
          : changeStrip(history, id, (day) =>
              openPage({ ctx, history, watches: byId, changed: () => void load() }, id, day),
            );
      list.replaceChildren(...watches.map((watch) => watchRow(ctx, watch, checks, stripOf(watchIdOf(watch.name)))));
      if (watches.length === 0)
        list.append(text === '' ? emptyState('还没有监视', '点右上角的“添加”开始。') : emptyState('没有匹配的监视'));
    } catch (error) {
      if (number === loads) list.replaceChildren(el('p', { class: 'status' }, errorMessage(error)));
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  search.addEventListener('input', () => {
    const url = new URL(window.location.href);
    if (search.value.trim()) url.searchParams.set('q', search.value);
    else url.searchParams.delete('q');
    window.history.replaceState(null, '', url);
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (list.isConnected) void load();
    }, 250);
  });
  await load();
  if (list.isConnected && typeof saved === 'number' && saved > 0) window.scrollTo(0, saved);
}
