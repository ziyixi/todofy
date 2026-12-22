/**
 * The first page (`/`): what happened, as charts (overview.ts), all in one screen. `/?watch=<id>` opens it with that
 * watch's window. With a time in its address (`/?range=7d`) the same tab shows every change found in it (record.ts).
 */
import { el, emptyState, kitButton } from '@ziyixi/ui-dom';
import { historyOf } from '../activity.ts';
import { api, errorMessage, listAllWatches } from '../api.ts';
import type { ViewContext } from '../app.ts';
import { watchIdOf } from '../format.ts';
import { overview, RECENT, recentPanel, type OverviewData } from './overview.ts';
import { ALL_CHANGES, RECORD_PATH, recordAsked, renderRecord } from './record.ts';
import { openPage, type WindowData } from './windows.ts';

/** What reading a change moves: the counts and the latest changes. */
async function readLatest(): Promise<Pick<OverviewData, 'service' | 'recent'>> {
  const [service, { changes }] = await Promise.all([
    api.getServiceStatus({ name: 'serviceStatus' }),
    api.listChanges({ parent: ALL_CHANGES, filter: 'state != SUPPRESSED', pageSize: RECENT }),
  ]);
  return { service, recent: changes };
}

export async function renderInbox(ctx: ViewContext): Promise<void> {
  const asked = recordAsked(window.location.search, ctx.host.now());
  if (asked !== null) return renderRecord(ctx, asked);
  const charts = el('div', {}, el('p', { class: 'status', role: 'status' }, '加载中…'));
  ctx.main.replaceChildren(el('h1', { class: 'visually-hidden' }, '网页监视'), charts);
  const toAll = () => ctx.go(RECORD_PATH);
  try {
    const [latest, activity, watches] = await Promise.all([
      readLatest(),
      api.getActivity({ name: 'activity' }),
      listAllWatches(),
    ]);
    const refresh = async (): Promise<void> => {
      try {
        const fresh = recentPanel({ ...data, ...(await readLatest()) }, windows, toAll);
        recent.replaceWith(fresh);
        recent = fresh;
      } catch {
        // The change was read; the panel says so the next time the page is opened.
      }
    };
    const windows: WindowData = {
      ctx,
      history: historyOf(activity, ctx.host.now()),
      watches: new Map(watches.map((watch) => [watchIdOf(watch.name), watch])),
      changed: () => void refresh(),
    };
    const data: OverviewData = { ...latest, history: windows.history, watches };
    let recent = recentPanel(data, windows, toAll);
    charts.replaceChildren(overview(data, windows, recent));
    const opened = new URLSearchParams(window.location.search).get('watch') ?? '';
    if (windows.watches.has(opened)) openPage(windows, opened);
  } catch (error) {
    charts.replaceChildren(emptyState('图表暂时读不到', errorMessage(error), kitButton('看全部变化', toAll)));
  }
}
