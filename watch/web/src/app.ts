/**
 * The UI's shell (../../docs/design.md §9): the shared app bar (the app switcher, the views, 添加 as its action), a
 * toast, and a router over the page's paths:
 *
 *   /                 what changed, as charts; with a time (`/?range=7d`) every change found in it
 *   /watches          the watches with their health
 *   /watches/<id>     one watch: its health, settings and changes
 *   /status           运行, the health view: the scheduler, the browser ledger and which page could not be read when
 *                     (the Worker's own /health is its liveness probe)
 *   /new              picking what to watch on a page (`/new#u=<encoded url>` from the phone's share sheet or a
 *                     bookmarklet), or a watch's block again (`/new?watch=<id>`)
 *   /new/whole        watching a whole page, a feed or a data interface, from a preview
 *
 * Mobile first, plain DOM (no framework), and nothing but the page's own API.
 */
import { mountSuiteBar } from '@ziyixi/ui-shell';
import { confirmDialog, type ConfirmOptions, el, emptyState, onShownAgain, toastRegion } from '@ziyixi/ui-dom';
import { renderAdd } from './views/add.ts';
import { renderDetail } from './views/detail.ts';
import { renderHealth } from './views/health.ts';
import { renderInbox } from './views/inbox.ts';
import { renderWatches } from './views/watches.ts';
import { renderWhole } from './views/whole.ts';

/** What the views need from the browser, replaceable in tests. */
export interface Host {
  readonly now: () => number;
  /** Asks before an action that cannot be taken back (the kit's confirmation dialog). */
  readonly confirm: (question: ConfirmOptions) => Promise<boolean>;
  /** Resolves after `ms`. */
  readonly wait: (ms: number) => Promise<void>;
}

const browserHost: Host = {
  now: () => Date.now(),
  confirm: confirmDialog,
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface ViewContext {
  readonly main: HTMLElement;
  readonly host: Host;
  /** Goes to a path of the UI (history entry, then render). */
  readonly go: (path: string) => void;
}

/** A view can refresh its data in place when it needs to keep form state. */
type View = (ctx: ViewContext, ...params: string[]) => Promise<void | (() => void)>;

const ROUTES: readonly (readonly [RegExp, View])[] = [
  [/^\/$/, renderInbox],
  [/^\/watches$/, renderWatches],
  [/^\/watches\/([a-z][a-z0-9-]{0,39})$/, renderDetail],
  [/^\/status$/, renderHealth],
  [/^\/new$/, renderAdd],
  [/^\/new\/whole$/, renderWhole],
];

/** Mounts the UI into `root` and renders the current path; resolves when the first view has rendered. */
export function mountApp(root: HTMLElement, host: Host = browserHost): Promise<void> {
  const main = el('main', { id: 'view' });
  // The 阅读 suite's bar, with 添加 as the page's action (not a tab).
  const bar = mountSuiteBar({ app: 'watch', route: () => window.location.pathname, go: (path) => go(path) });
  root.replaceChildren(bar.element, main, toastRegion());

  const link = (target: string, label: string, active: boolean, className: string) => {
    const node = el('a', { href: target, class: className, ...(active ? { 'aria-current': 'page' } : {}) }, label);
    node.addEventListener('click', (event) => {
      event.preventDefault();
      go(target);
    });
    return node;
  };

  let stopRefresh: (() => void) | undefined;
  let revision = 0;
  const rememberList = () => {
    if (window.location.pathname === '/watches') window.history.replaceState({ scrollY: window.scrollY }, '');
  };
  const render = async (): Promise<void> => {
    stopRefresh?.();
    const current = ++revision;
    const path = window.location.pathname;
    bar.paint();
    // 添加 is a link drawn as the kit's primary button.
    const add = link('/new', '添加', path.startsWith('/new'), 'pc-btn add');
    add.dataset.kind = 'primary';
    bar.end.replaceChildren(add);
    const route = ROUTES.map(([pattern, view]) => [pattern.exec(path), view] as const).find(
      ([match]) => match !== null,
    );
    main.replaceChildren();
    if (route === undefined) {
      main.append(emptyState('找不到这个页面'));
      return;
    }
    const [match, view] = route;
    const refresh = await view(ctx, ...(match?.slice(1) ?? []));
    if (current !== revision || view === renderAdd || view === renderWhole) return;
    stopRefresh = onShownAgain(() => {
      if (!main.isConnected || document.querySelector('dialog[open]')) return;
      if (refresh) refresh();
      else {
        rememberList();
        void render();
      }
    }, host.now);
  };
  const go = (path: string) => {
    rememberList();
    window.history.pushState(null, '', path);
    void render();
  };
  const ctx: ViewContext = { main, host, go };
  window.addEventListener('popstate', () => {
    if (main.isConnected) void render();
  });
  return render();
}
