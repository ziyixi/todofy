/**
 * The first page (`/`): what happened, as charts (overview.ts), and under them the change inbox: confirmed changes not
 * read yet, across every watch, newest first (ListChanges on watches/- with `state = NEW`), and the suppressed drawer:
 * what the rules dropped, each with its reason and an "忽略这一行" per line. Changes waiting for their confirmation fetch
 * are counted, not listed. `/?watch=<id>` opens the page with that watch's window.
 */
import { el, emptyState, kitButton } from '@ziyixi/ui-dom';
import type { Change } from '@ziyixi/proto/watch/ui/v1/change_pb';
import type { ListChangesResponse, ServiceStatus } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { historyOf } from '../activity.ts';
import { api, errorMessage, listAllWatches } from '../api.ts';
import type { ViewContext } from '../app.ts';
import { ms, watchIdOf } from '../format.ts';
import { changeCard, listPages } from './changes.ts';
import { overview, RECENT, recentPanel, type OverviewData } from './overview.ts';
import { openPage, type WindowData } from './windows.ts';

const PAGE = 20;
const ALL = 'watches/-';

const status = (text: string) => el('p', { class: 'status', role: 'status' }, text);

/** What the inbox's line says about the changes and pages it does not list. */
function notesOf(service: ServiceStatus): string {
  return [
    service.pendingChangeCount > 0 ? `${String(service.pendingChangeCount)} 个变化等待确认` : '',
    service.brokenWatchCount > 0 ? `${String(service.brokenWatchCount)} 个监视失效` : '',
    service.browserQuotaExhausted ? '今日 JS 配额已用完' : '',
  ]
    .filter((note) => note !== '')
    .join(' · ');
}

/** The latest changes of both lists together. */
function latest(...lists: readonly (readonly Change[])[]): Change[] {
  return lists
    .flat()
    .sort((a, b) => (ms(b.detectTime) ?? 0) - (ms(a.detectTime) ?? 0))
    .slice(0, RECENT);
}

/** What the rules dropped, loaded when it is opened. */
function suppressedDrawer(ctx: ViewContext) {
  const list = el('div', { class: 'list changes' });
  const summary = el('summary', {}, '被过滤的变化');
  const drawer = el('details', { class: 'drawer' }, summary, list);
  const load = (): Promise<void> =>
    listPages(
      list,
      (pageToken) => api.listChanges({ parent: ALL, filter: 'state = SUPPRESSED', pageSize: PAGE, pageToken }),
      {
        none: '没有被过滤的变化',
        card: (change) => changeCard(ctx, change, { showWatch: true, ignorable: true, onChange: () => void load() }),
      },
    );
  drawer.addEventListener('toggle', () => {
    if (drawer.open) void load();
  });
  return { drawer, count: (n: number) => summary.replaceChildren(`被过滤的变化（${String(n)}）`) };
}

export async function renderInbox(ctx: ViewContext): Promise<void> {
  const charts = el('div', {}, status('加载中…'));
  const title = el('h2', { id: 'unread' }, '没读的变化');
  const notes = status('');
  const list = el('section', { class: 'list changes', 'aria-labelledby': title.id });
  const { drawer, count } = suppressedDrawer(ctx);
  ctx.main.replaceChildren(el('h1', { class: 'visually-hidden' }, '网页监视'), charts, title, notes, list, drawer);

  let repaint: ((lists: Pick<OverviewData, 'service' | 'recent'>) => void) | null = null;

  const append = ({ changes, nextPageToken }: ListChangesResponse) => {
    list.querySelector('.more')?.remove();
    list.append(
      ...changes.map((change) =>
        changeCard(ctx, change, { showWatch: true, ignorable: false, onChange: () => void refresh() }),
      ),
    );
    if (nextPageToken !== '')
      list.append(
        el(
          'p',
          { class: 'more' },
          kitButton('更多', () => void more(nextPageToken)),
        ),
      );
  };
  const listNew = (pageToken = '') =>
    api.listChanges({ parent: ALL, filter: 'state = NEW', pageSize: PAGE, pageToken });
  const more = async (pageToken: string): Promise<void> => {
    try {
      append(await listNew(pageToken));
    } catch (error) {
      notes.textContent = errorMessage(error);
    }
  };
  /** Reads the lists again (on opening, and after a change was read); the charts' latest changes follow them. */
  const refresh = async (): Promise<Pick<OverviewData, 'service' | 'recent'> | null> => {
    try {
      const [unread, read, service] = await Promise.all([
        listNew(),
        api.listChanges({ parent: ALL, filter: 'state = ACKNOWLEDGED', pageSize: RECENT }),
        api.getServiceStatus({ name: 'serviceStatus' }),
      ]);
      list.replaceChildren();
      append(unread);
      if (unread.changes.length === 0) list.append(emptyState('没有新变化'));
      notes.textContent = notesOf(service);
      count(service.suppressedChangeCount);
      const lists = { service, recent: latest(unread.changes, read.changes) };
      repaint?.(lists);
      return lists;
    } catch (error) {
      notes.textContent = errorMessage(error);
      return null;
    }
  };

  const draw = async (): Promise<void> => {
    const lists = refresh();
    try {
      const [activity, watches] = await Promise.all([api.getActivity({ name: 'activity' }), listAllWatches()]);
      const read = await lists;
      if (read === null) return charts.replaceChildren();
      const history = historyOf(activity, ctx.host.now());
      const windows: WindowData = {
        ctx,
        history,
        watches: new Map(watches.map((watch) => [watchIdOf(watch.name), watch])),
        changed: () => void refresh(),
      };
      const recentOf = (data: OverviewData) =>
        recentPanel(ctx, data, windows, () => title.scrollIntoView({ block: 'start' }));
      const data = { ...read, history, watches };
      let recent = recentOf(data);
      charts.replaceChildren(overview(data, windows, recent));
      repaint = (next) => {
        const fresh = recentOf({ ...data, ...next });
        recent.replaceWith(fresh);
        recent = fresh;
      };
      const asked = new URLSearchParams(window.location.search).get('watch') ?? '';
      if (windows.watches.has(asked)) openPage(windows, asked);
    } catch (error) {
      charts.replaceChildren(status(errorMessage(error)));
      await lists;
    }
  };
  await draw();
}
