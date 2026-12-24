/**
 * The console's shell: the 个人控制台 bar, the pages 概览, 密钥 and 活动 by the part of the address after `#`, and one detail
 * window whose address says what it shows (`#app/tasks-copies`), so a link opens it and closing it goes back to its page.
 * One read of the overview fills everything; only an app's window reads more (its last 90 days).
 */
import { holdHeight, openDetail, type DetailWindow } from '@ziyixi/ui-charts';
import { el, emptyState, kitButton, toast, toastRegion } from '@ziyixi/ui-dom';
import { mountSuiteBar, pageApps } from '@ziyixi/ui-shell';
import type { Overview } from '@ziyixi/proto/storage/ui/v1/overview_pb';
import { api, errorMessage } from './api.ts';
import { asOf, MINUTE, ms } from './format.ts';
import { typeAgain, typedIn } from './forms.ts';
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
/** What is older than this when the owner comes back to the page is read again. */
const STALE = 5 * MINUTE;

/** What the way back from Dropbox says in the address when it made no connection (worker/src/dropbox.ts). */
const NOT_CONNECTED: Readonly<Record<string, string>> = {
  denied: '没有连接：你在 Dropbox 那边取消了。',
  expired: '没有连接：这次授权已经过期，请再连一次。',
  failed: '没有连接：Dropbox 没有给出授权，请再连一次。',
};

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
  readonly go: (path: string) => void;
  readonly keepAddress: () => boolean;
  readonly show: (at: string, detail: Detail) => void;
  readonly close: () => void;
}

/** The one detail window: opened by the first `show`, changed in place by the next. */
function oneWindow(): OneWindow {
  let open: {
    at: string;
    title: string;
    buttonsOnly: boolean;
    readonly view: DetailWindow;
    readonly box: Element;
  } | null = null;
  return {
    at: () => open?.at ?? '',
    go: (path) => {
      // The owner pressed the one-time key's 完成 button.
      if (open?.buttonsOnly && path === 'keys') open.buttonsOnly = false;
      window.location.hash = path.replace(/^\/?#/, '');
    },
    keepAddress: () => {
      // A window with its own address can receive Back as a hash change.
      if (!open?.buttonsOnly || hash() === open.at) return false;
      window.history.pushState(null, '', `#${open.at}`);
      return true;
    },
    show: (at, { title, body, buttonsOnly = false }) => {
      const heading = { title, buttonsOnly };
      if (open === null) {
        const view = openDetail(heading, ...body);
        // openDetail puts its dialog last on the page; closed by the owner, the address goes back to the page under it.
        const box = document.body.lastElementChild ?? document.body;
        open = { at, title, buttonsOnly, view, box };
        box.addEventListener('close', () => {
          open = null;
          if (!(hash() in VIEWS)) window.history.replaceState(null, '', `#${viewOf(hash())}`);
        });
        return;
      }
      if (open.at === at && open.title === title) {
        // The same thing, read again: it stays where it was scrolled to, with what was typed and not saved.
        const typed = typedIn(open.box);
        open.view.update(heading, ...body);
        typeAgain(open.box, typed);
      } else open.view.show(heading, ...body);
      Object.assign(open, { at, title, buttonsOnly });
    },
    close: () => open?.view.close(),
  };
}

/** Says once why the way back from Dropbox made no connection, and takes it out of the address. */
function sayNotConnected(): void {
  const { pathname, search } = window.location;
  const outcome = new URLSearchParams(search).get('dropbox');
  if (outcome === null) return;
  window.history.replaceState(null, '', `${pathname}#${hash()}`);
  const said = NOT_CONNECTED[outcome];
  if (said !== undefined) toast(said, { tone: 'danger' });
}

/** Makes a change and says what became of it; refused or done, the page then shows what is stored now. */
function acting(load: () => Promise<void>): Page['act'] {
  return async (change, done) => {
    let changed = false;
    try {
      await change();
      changed = true;
      const said = typeof done === 'string' ? done : done();
      if (said !== '') toast(said);
    } catch (error) {
      toast(errorMessage(error), { tone: 'danger' });
    }
    await load().catch(() => undefined);
    return changed;
  };
}

type Redraw = (failed: boolean) => Promise<void>;

/**
 * Mounts the console into `root`; resolves when the first page is drawn. `mounted` gets what reads and draws it again,
 * for when it opened with a kept answer and another one came. After a failure it draws nothing that was kept.
 */
export function mountApp(root: HTMLElement, mounted?: (redraw: Redraw) => void): Promise<void> {
  const main = el('main', {});
  const detail = oneWindow();
  const { go } = detail;
  const bar = mountSuiteBar({ app: 'storage', route: () => `/#${viewOf(hash())}`, go });
  const updated = el('span', { class: 'updated' });
  const refresh = kitButton('刷新', () => void reload(), { size: 's' });
  bar.end.replaceChildren(updated, refresh);
  root.replaceChildren(bar.element, main, toastRegion());
  main.append(el('p', { class: 'loading', role: 'status' }, '正在读取…'));

  const extra = pageApps();
  let overview: Overview | null = null;
  let page: Page | null = null;
  // The days read before stay in the window while they are read again: without them it gets shorter and jumps up.
  const longDays = new Map<string, ReadonlyMap<string, DayRecord>>();
  let asked = new Set<string>();

  const readLong = async (namespace: string): Promise<void> => {
    const round = asked;
    let days = longDays.get(namespace) ?? new Map<string, DayRecord>();
    try {
      const { namespaceDays } = await api.listNamespaceDays({ parent: `namespaces/${namespace}`, pageSize: 90 });
      days = historyOf(namespaceDays).get(namespace) ?? new Map<string, DayRecord>();
    } catch (error) {
      toast(errorMessage(error), { tone: 'danger' });
    }
    if (round !== asked) return;
    longDays.set(namespace, days);
    paintDetail();
  };

  const pageOf = (read: Overview): Page => ({
    model: modelOf(read, Date.now()),
    name: (namespace) => appName(namespace, extra),
    open: go,
    act: acting(load),
    again: () => reload(),
    longHistory: (namespace) => {
      if (!asked.has(namespace)) {
        asked.add(namespace);
        void readLong(namespace);
      }
      return longDays.get(namespace) ?? null;
    },
  });

  function paintDetail(): void {
    const at = hash();
    if (page === null) return;
    if (at === NEW_KEY) {
      // A form under the owner's hands is not drawn again by a refresh.
      if (detail.at() !== NEW_KEY) detail.show(at, newKeyDetail(page, showKey));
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

  /** What became of a new key. Its window may have been closed in the meantime, but the key is shown only once. */
  function showKey(made: Detail): void {
    detail.show(NEW_KEY, made);
    if (hash() !== NEW_KEY) go(NEW_KEY);
  }

  /** The time of what the page shows, with its date once that is another day. */
  function stamp(): void {
    updated.textContent = overview === null ? '' : `更新于 ${asOf(ms(overview.generateTime), Date.now())}`;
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
    if (detail.keepAddress()) return;
    const view = viewOf(hash());
    if (view === shown) paintDetail();
    else paint();
    shown = view;
  });

  async function load(): Promise<void> {
    overview = await api.getOverview({ name: 'overview' });
    asked = new Set();
    page = pageOf(overview);
    stamp();
    holdHeight(main);
    paint();
  }

  async function reload(failed = false): Promise<void> {
    refresh.disabled = true;
    if (failed) {
      overview = null;
      page = null;
      stamp();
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

  // A page left open for hours says 今天 and 刚刚 of another time. A field in the owner's hands is left alone.
  window.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || overview === null) return;
    stamp();
    const { activeElement: held } = document;
    const inHand = held instanceof HTMLInputElement && held.type !== 'checkbox';
    if (!inHand && Date.now() - ms(overview.generateTime) >= STALE) void reload();
  });

  mounted?.(reload);
  paint();
  // Said once the window 额度和连接 is open: a toast from before would be under it.
  return reload().then(sayNotConnected);
}
