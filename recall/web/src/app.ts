/**
 * The UI's shell (../../docs/design.md §8): the 阅读 suite's sticky bar with Recall's three pages and one quiet status
 * line (the latest upload and the Dropbox backup, or the problem in the warning color), a toast, and a router over the
 * page's paths, whose URL always holds the state (reload and back work):
 *
 *   /                      时间线: two weeks as charts over today's diary (?site=<host> opens that site's window)
 *   /day/<YYYY-MM-DD>      a day's hours and sessions (?hour=9 opens at that hour; / with ?hour= or ?device= is today's)
 *   /search?q=…&site=…     搜索: words and filters (query.ts)
 *   /pages/<id>?q=…        a page's detail, over the tab it came from (the tab stays marked)
 *   /settings              设置: devices, the upload tokens, the Dropbox backup, storage, the site lists
 *
 * `/` anywhere focuses the search box. Back returns to where the owner was: each history entry keeps its scroll
 * position and what its view kept of itself (the search's results, the timeline's open session), in memory, and the
 * view draws itself from that instead of asking again. Mobile first, plain DOM (no
 * framework), and nothing but the page's own API.
 */
import type { ServiceStatus } from '@ziyixi/proto/recall/ui/v1/status_pb';
import { mountSuiteBar } from '@ziyixi/ui-shell';
import { api } from './api.ts';
import { emptyState } from './components.ts';
import { dayKey, parseDay } from './day.ts';
import { confirmMessage, el, toastRegion, typing, type ConfirmOptions } from '@ziyixi/ui-dom';
import { statusParts } from './health.ts';
import type { WindowChoice } from './views/windows.ts';
import { renderOverview } from './views/overview.ts';
import { renderPage } from './views/page.ts';
import { renderSearch } from './views/search.ts';
import { renderSettings } from './views/settings.ts';
import { renderTimeline } from './views/timeline.ts';

/** What the views need from the browser, replaceable in tests. */
export interface Host {
  readonly now: () => number;
  /**
   * Asks before a step that cannot be taken back, in the kit's dialog: the message's question is its title, the rest
   * its body; `choice` names and colours the confirming button.
   */
  readonly confirm: (message: string, choice?: Pick<ConfirmOptions, 'confirmLabel' | 'danger'>) => Promise<boolean>;
  /** Opens a page's own URL in a new tab, without a referrer. */
  readonly open: (url: string) => void;
  /** Leaves the UI for `url` in this tab (Dropbox's authorization page, which comes back to /settings). */
  readonly navigate: (url: string) => void;
  /** A fine pointer that hovers (a desktop): the search box takes the focus on arrival there. */
  readonly desktop: () => boolean;
}

const browserHost: Host = {
  now: () => Date.now(),
  confirm: confirmMessage,
  open: (url) => {
    window.open(url, '_blank', 'noopener,noreferrer');
  },
  navigate: (url) => {
    window.location.assign(url);
  },
  desktop: () =>
    typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover) and (pointer: fine)').matches,
};

export type Tab = 'timeline' | 'search' | 'settings';

export interface ViewContext {
  readonly main: HTMLElement;
  readonly host: Host;
  /** Opens a path of the UI as a new history entry. */
  readonly go: (path: string) => Promise<void>;
  /** Puts a view's own state into the current entry's URL, without rendering again (the search as it changes). */
  readonly replace: (path: string) => void;
  /** Leaves a page's detail for the page it was opened from; `changed`: what the views kept no longer holds. */
  readonly back: (changed?: boolean) => void;
  /** What the views kept no longer holds (a deletion on this page): Back draws them anew, and the status is read again. */
  readonly changed: () => void;
  /** The service status of this page view (the header's), loaded once per navigation, and again after a failure or a change. */
  readonly status: () => Promise<ServiceStatus>;
  /** Runs `cleanup` when the page is left (a view's document listeners). */
  readonly onLeave: (cleanup: () => void) => void;
  /** How the view takes what it keeps of itself when the owner leaves it for another page (to come back to it). */
  readonly keep: (snapshot: () => unknown) => void;
  /** Only the overview has a drill-down history. Its content stays in this tab's bounded memory. */
  readonly windows: {
    readonly push: (choice: WindowChoice) => void;
    readonly close: () => void;
    readonly restored: () => Kept['detail'];
  };
  /** What the view kept of itself in this history entry, when back returns to it; undefined on a fresh visit. */
  readonly restored: () => unknown;
}

/** What a history entry keeps when the owner leaves it: where the page was scrolled, and its view's snapshot. */
interface Kept {
  readonly scrollY: number;
  readonly detail?: { readonly choice: WindowChoice; readonly depth: number; readonly scrollTop: number };
  readonly view: unknown;
}

/** History entries kept at most (the oldest go first). */
const KEPT_ENTRIES = 30;

function trim(kept: Map<string, Kept>): void {
  for (const key of kept.keys()) {
    if (kept.size <= KEPT_ENTRIES) break;
    kept.delete(key);
  }
}

/** Leaves of what each entry kept only where its page was scrolled. */
function dropViews(kept: Map<string, Kept>): void {
  for (const [key, { scrollY }] of kept) kept.set(key, { scrollY, view: undefined });
}

/** Scrolls the page to `y` (the page's own scroller: the view restores where it was). */
function scrollPage(y: number): void {
  const scroller = document.scrollingElement ?? document.documentElement;
  scroller.scrollTop = y;
}

/** The page of the suite's bar each view belongs to, as the path that marks it. */
const TABS: Readonly<Record<Tab, string>> = { timeline: '/', search: '/search', settings: '/settings' };

/** The view of a path and the tab it marks; null when the UI has no such page. */
function route(
  path: string,
  query: URLSearchParams,
): { readonly tab: Tab; readonly render: (ctx: ViewContext) => Promise<void> } | null {
  if (path === '/') {
    const day = query.has('hour') || query.has('device');
    return { tab: 'timeline', render: day ? (ctx) => renderTimeline(ctx, null) : renderOverview };
  }
  const day = /^\/day\/([0-9-]+)$/.exec(path);
  if (day !== null) {
    const key = parseDay(day[1] ?? '');
    return key === null || key !== day[1] ? null : { tab: 'timeline', render: (ctx) => renderTimeline(ctx, key) };
  }
  if (path === '/search') return { tab: 'search', render: renderSearch };
  if (path === '/settings') return { tab: 'settings', render: renderSettings };
  const page = /^\/pages\/([0-9a-f]{32})$/.exec(path);
  if (page !== null) {
    // Over the tab it was opened from (kept in the history entry); a reloaded or shared link: 搜索 when it carries a query.
    const from = (window.history.state as { from?: unknown } | null)?.from;
    const tab =
      typeof from === 'string' && Object.hasOwn(TABS, from) ? (from as Tab) : query.has('q') ? 'search' : 'timeline';
    return { tab, render: (ctx) => renderPage(ctx, page[1] ?? '') };
  }
  return null;
}

/** This history entry's key (each entry gets one, so that what it kept can be found again). */
function entryKey(): string {
  const state = window.history.state as { key?: unknown } | null;
  if (typeof state?.key === 'string') return state.key;
  const key = crypto.randomUUID();
  window.history.replaceState({ ...(state ?? {}), key }, '');
  return key;
}

/** The 阅读 suite's bar (the status line at its right end), the view and the toast. */
function mountShell(root: HTMLElement, route: () => string, go: (path: string) => void) {
  const main = el('main', { id: 'view' });
  const line = el('p', { class: 'status-line' });
  const bar = mountSuiteBar({ app: 'recall', route, go });
  bar.end.append(line);
  root.replaceChildren(bar.element, main, toastRegion());
  // The sticky header's height, for what sticks under it (a page's find bar).
  const header = bar.element.querySelector<HTMLElement>('.pc-appbar');
  if (typeof ResizeObserver === 'function' && header !== null) {
    new ResizeObserver(() => {
      document.documentElement.style.setProperty('--top-height', `${String(header.offsetHeight)}px`);
    }).observe(header);
  }
  return { main, bar, line };
}

const RETURN_REFRESH_MS = 5 * 60_000;

/** The shell owns Back, the search shortcut and refresh on return to a stale diary. */
function watchNavigation(
  { main, host, go }: ViewContext,
  lastRender: () => number,
  restore: (foreground: boolean) => void,
) {
  // A UI mounted again (a test's next page) leaves the one before it deaf.
  window.addEventListener('popstate', () => {
    if (main.isConnected) restore(false);
  });
  // A phone can resume the same tab days later. Let an open dialog or unfinished search keep its DOM.
  document.addEventListener('visibilitychange', () => {
    if (!main.isConnected || document.hidden || !/^\/(?:day\/[^/]+)?$/.test(window.location.pathname)) return;
    const now = host.now();
    const renderedAt = lastRender();
    if (dayKey(now) === dayKey(renderedAt) && now - renderedAt < RETURN_REFRESH_MS) return;
    if (
      document.querySelector('dialog[open], .pc-pop') ||
      document.activeElement?.closest('input,textarea,select,[contenteditable]') ||
      main.querySelector<HTMLInputElement>('.search-form input')?.value
    )
      return;
    restore(true);
  });
  // `/` anywhere focuses the search box (on 搜索 itself, or after opening it).
  document.addEventListener('keydown', (event) => {
    if (!main.isConnected || event.key !== '/' || event.altKey || event.ctrlKey || event.metaKey || typing(event))
      return;
    event.preventDefault();
    const focusBox = () => document.querySelector<HTMLInputElement>('#q')?.focus();
    if (window.location.pathname === '/search') focusBox();
    else void go('/search').then(focusBox);
  });
}

/** Mounts the UI into `root` and renders the current path; resolves when the first view has rendered. */
export function mountApp(root: HTMLElement, host: Host = browserHost): Promise<void> {
  window.history.scrollRestoration = 'manual';

  // Set by readStatus, which every render calls before its view.
  let status!: Promise<ServiceStatus>;
  let statusFailed = false;
  let current: Tab | null = null;
  let leaving: (() => void)[] = [];
  const kept = new Map<string, Kept>();
  let snapshot: (() => unknown) | null = null;
  let renderedAt = host.now();
  let detail: Kept['detail'];
  let restoring: Kept | undefined;

  // A page is marked under the view it was opened from, which its own path does not say; an unknown path marks nothing.
  const { main, bar, line } = mountShell(
    root,
    () => (current === null ? window.location.pathname : TABS[current]),
    (path) => void go(path),
  );

  const readStatus = () => {
    statusFailed = false;
    status = api.getServiceStatus({ name: 'serviceStatus' });
    status.then(
      (answer) => {
        line.replaceChildren(...statusParts(answer, host.now()));
      },
      () => {
        statusFailed = true;
        line.replaceChildren(el('span', { class: 'problem' }, '状态读取失败'));
      },
    );
  };

  /** Renders the current path; `restore` (back or forward) draws the view from what its entry kept, if anything. */
  const render = async (restore = false): Promise<void> => {
    renderedAt = host.now();
    for (const cleanup of leaving) cleanup();
    leaving = [];
    snapshot = null;
    restoring = restore ? kept.get(entryKey()) : undefined;
    detail = restoring?.detail;
    readStatus();
    // A page's text reads best in a narrow column; everything else takes the shared full width.
    main.classList.toggle('wide', !window.location.pathname.startsWith('/pages/'));
    const found = route(window.location.pathname, new URLSearchParams(window.location.search));
    current = found?.tab ?? null;
    bar.paint();
    main.replaceChildren();
    if (found === null) {
      main.append(emptyState('找不到这个页面'));
      return;
    }
    const back = restoring;
    await found.render(ctx);
    restoring = undefined;
    if (back !== undefined) scrollPage(back.scrollY);
  };
  const remember = (scrollTop = document.querySelector('dialog[open]')?.scrollTop ?? 0) => {
    kept.set(entryKey(), {
      scrollY: window.scrollY,
      view: snapshot?.(),
      ...(detail ? { detail: { ...detail, scrollTop } } : {}),
    });
    trim(kept);
  };
  const push = (path: string) => {
    remember();
    window.history.pushState({ from: current, key: crypto.randomUUID() }, '', path);
  };
  const go = (path: string): Promise<void> => {
    push(path);
    scrollPage(0);
    return render();
  };
  const ctx: ViewContext = {
    main,
    host,
    go,
    replace: (path) => {
      window.history.replaceState(window.history.state, '', path);
    },
    back: (changed = false) => {
      if (changed) dropViews(kept);
      if ((window.history.state as { from?: unknown } | null)?.from != null) window.history.back();
      else void go('/');
    },
    changed: () => {
      dropViews(kept);
      readStatus();
    },
    // A view's 重试 after a failed status asks again.
    status: () => {
      if (statusFailed) readStatus();
      return status;
    },
    onLeave: (cleanup) => {
      leaving.push(cleanup);
    },
    keep: (take) => {
      snapshot = take;
    },
    windows: {
      push: (choice) => {
        // ‹ › of an hour's window: the hour beside it takes its entry, so Back leaves the hours in one step.
        const beside = detail?.choice.kind === 'hour' && choice.kind === 'hour';
        const path = window.location.pathname + window.location.search;
        // A shared site link also needs a plain overview underneath it.
        if (!detail && new URLSearchParams(window.location.search).has('site')) ctx.replace('/');
        if (!beside) push(path);
        detail = { choice, depth: (detail?.depth ?? 0) + (beside ? 0 : 1), scrollTop: 0 };
        remember(0);
      },
      close: () => {
        if (detail) window.history.go(-detail.depth);
      },
      restored: () => restoring?.detail,
    },
    restored: () => restoring?.view,
  };
  watchNavigation(
    ctx,
    () => renderedAt,
    (foreground) => {
      if (foreground) remember();
      void render(true);
    },
  );
  return render();
}
