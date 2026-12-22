/**
 * The console's shell: the 个人控制台 bar, the pages 概览, 密钥 and 活动 by the part of the address after `#`, and one detail
 * window whose address says what it shows (`#app/tasks-copies`), so a link opens it and closing it goes back to its page.
 * One read of the overview fills everything; only an app's window reads more (its last 90 days).
 */
import { openDetail, type DetailWindow } from '@ziyixi/ui-charts';
import { el, emptyState, kitButton, toast, toastRegion } from '@ziyixi/ui-dom';
import { mountSuiteBar, pageApps } from '@ziyixi/ui-shell';
import type { Overview } from '@ziyixi/proto/storage/ui/v1/overview_pb';
import { api, errorMessage } from './api.ts';
import { asOf, ms } from './format.ts';
import { historyOf, modelOf, type DayRecord } from './model.ts';
import { appName } from './names.ts';
import { note, type Detail, type Page } from './page.ts';
import { activityPage, requestsDetail } from './views/activity.ts';
import { appDetail, appsDetail } from './views/app-detail.ts';
import { copyDetail, dayDetail } from './views/day-details.ts';
import { keyDetail, keysPage, newKeyDetail } from './views/keys.ts';
import { overviewPage } from './views/overview.ts';
import { spaceDetail } from './views/space.ts';
import { copiesDetail, drillsDetail, scanDetail, writeDetail } from './views/step-details.ts';
import { trashDetail } from './views/trash.ts';

type View = 'overview' | 'keys' | 'activity';

const VIEWS: Readonly<Record<View, { readonly title: string; readonly draw: (page: Page) => HTMLElement[] }>> = {
  overview: { title: '', draw: overviewPage },
  keys: { title: '密钥', draw: keysPage },
  activity: { title: '活动', draw: activityPage },
};

const NAMESPACE = '([a-z][a-z0-9_-]{0,63})';
const UTC_DAY = '(\\d{4}-\\d{2}-\\d{2})';

interface Route {
  readonly pattern: RegExp;
  readonly view: View;
  readonly draw: (page: Page, ...params: string[]) => Detail;
}

const route = (pattern: string, view: View, draw: Route['draw']): Route => ({
  pattern: new RegExp(`^${pattern}$`),
  view,
  draw,
});

const NEW_KEY = 'new-key';
const UNREADABLE = '读不到存储的状态';

/** What each address opens over its page. */
const DETAILS: readonly Route[] = [
  route('apps', 'overview', appsDetail),
  route(`app/${NAMESPACE}`, 'overview', (page, namespace = '') => appDetail(page, namespace)),
  route(`copy/${NAMESPACE}/${UTC_DAY}`, 'overview', (page, namespace = '', day = '') =>
    copyDetail(page, namespace, day),
  ),
  route(`day/${UTC_DAY}`, 'overview', (page, day = '') => dayDetail(page, day)),
  route('space', 'overview', spaceDetail),
  route('step/write', 'overview', writeDetail),
  route('step/copies', 'overview', copiesDetail),
  route('step/scan', 'overview', scanDetail),
  route('step/trash', 'overview', trashDetail),
  route('step/drills', 'overview', drillsDetail),
  route('key/([0-9a-f-]{36})', 'keys', (page, id = '') => keyDetail(page, id)),
  route(`requests/${UTC_DAY}`, 'activity', (page, day = '') => requestsDetail(page, day)),
];

const hash = (): string => window.location.hash.slice(1);

function viewOf(at: string): View {
  if (at === NEW_KEY) return 'keys';
  if (at in VIEWS) return at as View;
  return DETAILS.find(({ pattern }) => pattern.test(at))?.view ?? 'overview';
}

interface OneWindow {
  /** The address it shows; empty while it is closed. */
  readonly at: () => string;
  readonly show: (at: string, detail: Detail) => void;
  readonly close: () => void;
}

/** The one detail window: opened by the first `show`, changed in place by the next. */
function oneWindow(): OneWindow {
  let open: { at: string; readonly view: DetailWindow } | null = null;
  return {
    at: () => open?.at ?? '',
    show: (at, { title, body }) => {
      if (open !== null) {
        open.view.show(title, ...body);
        open.at = at;
        return;
      }
      open = { at, view: openDetail(title, ...body) };
      // openDetail puts its dialog last on the page; closed by the owner, the address goes back to the page under it.
      document.body.lastElementChild?.addEventListener('close', () => {
        open = null;
        if (!(hash() in VIEWS)) window.history.replaceState(null, '', `#${viewOf(hash())}`);
      });
    },
    close: () => open?.view.close(),
  };
}

type Redraw = (failed: boolean) => Promise<void>;

/**
 * Mounts the console into `root`; resolves when the first page is drawn. `mounted` gets what reads and draws it again,
 * for when it opened with a kept answer and another one came. After a failure it draws nothing that was kept.
 */
export function mountApp(root: HTMLElement, mounted?: (redraw: Redraw) => void): Promise<void> {
  const main = el('main', {});
  const go = (path: string) => {
    window.location.hash = path.replace(/^\/?#/, '');
  };
  const bar = mountSuiteBar({ app: 'storage', route: () => `/#${viewOf(hash())}`, go });
  const updated = el('span', { class: 'updated' });
  const refresh = kitButton('刷新', () => void reload(), { size: 's' });
  bar.end.replaceChildren(updated, refresh);
  root.replaceChildren(bar.element, main, toastRegion());
  main.append(el('p', { class: 'loading', role: 'status' }, '正在读取…'));

  const extra = pageApps();
  let overview: Overview | null = null;
  let page: Page | null = null;
  const detail = oneWindow();
  let longDays = new Map<string, ReadonlyMap<string, DayRecord> | null>();

  const readLong = async (namespace: string): Promise<void> => {
    const asked = longDays;
    try {
      const { namespaceDays } = await api.listNamespaceDays({ parent: `namespaces/${namespace}`, pageSize: 90 });
      asked.set(namespace, historyOf(namespaceDays).get(namespace) ?? new Map<string, DayRecord>());
    } catch (error) {
      asked.set(namespace, new Map<string, DayRecord>());
      toast(errorMessage(error), { tone: 'danger' });
    }
    if (asked === longDays) paintDetail();
  };

  const act = async (change: () => Promise<unknown>, done: string): Promise<boolean> => {
    let changed = false;
    try {
      await change();
      changed = true;
      toast(done);
    } catch (error) {
      toast(errorMessage(error), { tone: 'danger' });
    }
    // Refused or done, the page shows what is stored now.
    await load().catch(() => undefined);
    return changed;
  };

  const pageOf = (read: Overview): Page => ({
    model: modelOf(read, Date.now()),
    name: (namespace) => appName(namespace, extra),
    open: go,
    act,
    longHistory: (namespace) => {
      const kept = longDays.get(namespace);
      if (kept !== undefined) return kept;
      longDays.set(namespace, null);
      void readLong(namespace);
      return null;
    },
  });

  function paintDetail(): void {
    const at = hash();
    if (page === null) return;
    if (at === NEW_KEY) {
      // A form under the owner's hands is not drawn again by a refresh.
      if (detail.at() !== NEW_KEY)
        detail.show(
          at,
          newKeyDetail(page, (body) => detail.show(NEW_KEY, { title: '新密钥', body })),
        );
      return;
    }
    for (const { pattern, draw } of DETAILS) {
      const match = pattern.exec(at);
      if (match === null) continue;
      detail.show(at, draw(page, ...match.slice(1)));
      return;
    }
    detail.close();
  }

  function paint(): void {
    const view = viewOf(hash());
    bar.paint();
    document.title = `${VIEWS[view].title === '' ? '' : `${VIEWS[view].title} · `}存储 · 个人控制台`;
    if (page === null) return;
    main.replaceChildren(...VIEWS[view].draw(page));
    paintDetail();
  }

  let shown: View = viewOf(hash());
  window.addEventListener('hashchange', () => {
    const view = viewOf(hash());
    if (view === shown) paintDetail();
    else paint();
    shown = view;
  });

  async function load(): Promise<void> {
    overview = await api.getOverview({ name: 'overview' });
    longDays = new Map();
    page = pageOf(overview);
    updated.textContent = `更新于 ${asOf(ms(overview.generateTime), Date.now())}`;
    paint();
  }

  async function reload(failed = false): Promise<void> {
    refresh.disabled = true;
    if (failed) {
      overview = null;
      page = null;
      updated.textContent = '';
    }
    try {
      await load();
    } catch (error) {
      const why = errorMessage(error);
      if (overview === null) {
        const again = kitButton('再试一次', () => void reload());
        main.replaceChildren(emptyState(UNREADABLE, why, again));
        // A form under the owner's hands stays, as in paintDetail.
        if (!['', NEW_KEY].includes(detail.at())) detail.show(detail.at(), { title: UNREADABLE, body: [note(why)] });
      } else toast(why, { tone: 'danger' });
    } finally {
      refresh.disabled = false;
    }
  }

  mounted?.(reload);
  paint();
  return reload();
}
