/**
 * The UI's shell (../../docs/design.md §9): the shared app bar (the app switcher, the views, 添加 as its action), a
 * toast, and a router over the page's paths:
 *
 *   /                 the change inbox (new changes across watches) and the suppressed drawer
 *   /watches          the watches with their health
 *   /watches/<id>     one watch: its health, settings and changes
 *   /status           运行, the health view: the scheduler, the browser ledger and every watch that is not well (the
 *                     Worker's own /health is its liveness probe)
 *   /new              adding a watch from a preview (`/new#u=<encoded url>` from the phone's share sheet or a bookmarklet)
 *
 * Mobile first, light and dark from the system (the shared tokens), plain DOM (no framework), and nothing but the page's own API.
 */
import { appName, mountAppSwitcher } from '@ziyixi/ui-shell';
import { confirmDialog, type ConfirmOptions, el, emptyState } from '@ziyixi/ui-dom';
import { renderAdd } from './views/add.ts';
import { renderDetail } from './views/detail.ts';
import { renderHealth } from './views/health.ts';
import { renderInbox } from './views/inbox.ts';
import { renderWatches } from './views/watches.ts';

/** What the views need from the browser, replaceable in tests. */
export interface Host {
  readonly now: () => number;
  /** Asks before an action that cannot be taken back (the kit's confirmation dialog). */
  readonly confirm: (question: ConfirmOptions) => Promise<boolean>;
}

const browserHost: Host = {
  now: () => Date.now(),
  confirm: confirmDialog,
};

export interface ViewContext {
  readonly main: HTMLElement;
  readonly host: Host;
  /** Goes to a path of the UI (history entry, then render). */
  readonly go: (path: string) => void;
}

type View = (ctx: ViewContext, ...params: string[]) => Promise<void>;

const ROUTES: readonly (readonly [RegExp, View])[] = [
  [/^\/$/, renderInbox],
  [/^\/watches$/, renderWatches],
  [/^\/watches\/([a-z][a-z0-9-]{0,39})$/, renderDetail],
  [/^\/status$/, renderHealth],
  [/^\/new$/, renderAdd],
];

const TABS: readonly (readonly [string, string])[] = [
  ['/', '变化'],
  ['/watches', '监视'],
  ['/status', '运行'],
];

/** "监视 · 网页监视": the page, then the app, as every app names its browser tab. */
function pageTitle(path: string): string {
  const page =
    path === '/new' ? '添加' : TABS.find(([target]) => (target === '/' ? path === '/' : path.startsWith(target)))?.[1];
  return page === undefined ? appName('watch') : `${page} · ${appName('watch')}`;
}

/** Mounts the UI into `root` and renders the current path; resolves when the first view has rendered. */
export function mountApp(root: HTMLElement, host: Host = browserHost): Promise<void> {
  const main = el('main', { id: 'view' });
  const nav = el('nav', { class: 'pc-tabs tabs', 'aria-label': '页面' });
  const end = el('div', { class: 'pc-appbar-end' });
  const toastBox = el('div', { id: 'toast', class: 'toast', role: 'status', 'aria-live': 'polite', hidden: true });
  // The shared app bar: the app switcher in place of the name, the tabs, and 添加 as the page's action (not a tab).
  const brand = el('span', { class: 'pc-switcher' });
  root.replaceChildren(
    el('header', { class: 'pc-appbar top' }, el('div', { class: 'pc-appbar-inner' }, brand, nav, end)),
    main,
    toastBox,
  );
  mountAppSwitcher(brand, { current: 'watch' });

  const link = (target: string, label: string, active: boolean, className: string) => {
    const node = el('a', { href: target, class: className, ...(active ? { 'aria-current': 'page' } : {}) }, label);
    node.addEventListener('click', (event) => {
      event.preventDefault();
      go(target);
    });
    return node;
  };

  const render = async (): Promise<void> => {
    const path = window.location.pathname;
    nav.replaceChildren(
      ...TABS.map(([target, label]) =>
        link(target, label, target === '/' ? path === '/' : path.startsWith(target), 'pc-tab'),
      ),
    );
    // 添加 is a link drawn as the kit's primary button.
    const add = link('/new', '添加', path === '/new', 'pc-btn add');
    add.dataset.kind = 'primary';
    end.replaceChildren(add);
    document.title = pageTitle(path);
    const route = ROUTES.map(([pattern, view]) => [pattern.exec(path), view] as const).find(
      ([match]) => match !== null,
    );
    main.replaceChildren();
    if (route === undefined) {
      main.append(emptyState('找不到这个页面'));
      return;
    }
    const [match, view] = route;
    await view(ctx, ...(match?.slice(1) ?? []));
  };
  const go = (path: string) => {
    window.history.pushState(null, '', path);
    void render();
  };
  const ctx: ViewContext = { main, host, go };
  window.addEventListener('popstate', () => {
    void render();
  });
  return render();
}
