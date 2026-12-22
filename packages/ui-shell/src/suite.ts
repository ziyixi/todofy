/**
 * The suites: apps on several hosts that do one job share one name in the switcher and one tab row. Each app keeps its
 * own host, bundle and API; what it draws here is only links. A page on the same app is a path its router follows, a
 * page on another app a full https address in the zone of the page (appUrl). Data only: no DOM, no framework; the bar
 * is drawn by suite-bar.ts, or by react.tsx for the React apps.
 */
import { APPS, appUrl, type ShellApp } from './apps.ts';
import type { IconName } from './icon-paths.ts';

export interface SuitePage {
  readonly label: string;
  /** The app that serves it (an APPS id). */
  readonly app: string;
  /**
   * Where the link opens on its app: a path, with the part after `#` for an app that routes by it (`/#/usage`). Never
   * `/health`: there every service itself answers that it runs, not its page.
   */
  readonly path: string;
  /** Routes on its app that also count as this page (a message under 来信); `path` always does. */
  readonly also?: readonly string[];
}

export interface SuiteTab extends SuitePage {
  /** Its mark in the bar at the bottom of a phone's page. */
  readonly icon: IconName;
  /** The tab's pages, in order (the first is where the tab opens); none when the tab is one page. */
  readonly pages: readonly SuitePage[];
}

/** A suite, with the fields of the one switcher row it gives its apps (whose group is theirs: groupOf). */
export interface Suite extends Pick<ShellApp, 'id' | 'name' | 'icon' | 'hue'> {
  readonly tabs: readonly SuiteTab[];
}

type Page = readonly [label: string, app: string, path: string, ...also: string[]];

const page = ([label, app, path, ...also]: Page): SuitePage => ({ label, app, path, also });

/** A tab that opens the first of `pages`; one page is the tab itself. */
function tab(label: string, icon: IconName, ...pages: readonly [Page, ...Page[]]): SuiteTab {
  return { ...page(pages[0]), label, icon, pages: pages.length === 1 ? [] : pages.map(page) };
}

export const SUITES: readonly Suite[] = [
  {
    id: 'mail',
    name: '邮件',
    icon: 'mail',
    hue: 'blue',
    tabs: [
      tab('总览', 'chart-column', ['总览', 'mailsort', '/overview', '/review']),
      tab('来信', 'inbox', ['来信', 'mail-hero', '/inbox', '/messages']),
      tab('日报', 'newspaper', ['日报', 'todofy', '/digest'], ['事件', 'todofy', '/events', '/attention']),
      tab(
        '投递',
        'send',
        ['概览', 'mail-hero', '/dashboard'],
        ['记录', 'mail-hero', '/deliveries'],
        ['Webhook 目标', 'mail-hero', '/endpoints'],
      ),
      tab(
        '设置',
        'settings',
        ['分级', 'mailsort', '/labels'],
        ['分拣设置', 'mailsort', '/settings'],
        ['收件设置', 'mail-hero', '/settings', '/setup'],
        ['摘要设置', 'todofy', '/setup'],
        ['摘要健康', 'todofy', '/status', '/more'],
        ['模型预算', 'todofy', '/budget'],
      ),
    ],
  },
  {
    id: 'reading',
    name: '阅读',
    icon: 'newspaper',
    hue: 'amber',
    tabs: [
      tab(
        '每日简报',
        'newspaper',
        ['今天', 'newsletter-console', '/#/'],
        ['期刊', 'newsletter-console', '/#/issues'],
        ['来源', 'newsletter-console', '/#/sources'],
        ['模型', 'newsletter-console', '/#/models'],
        ['运行记录', 'newsletter-console', '/#/runs'],
        ['备份', 'newsletter-console', '/#/backup'],
      ),
      tab(
        '网页监视',
        'eye',
        ['变化', 'watch', '/'],
        ['监视', 'watch', '/watches', '/new'],
        ['运行', 'watch', '/status'],
      ),
      tab('浏览记录', 'history', ['时间线', 'recall', '/', '/day', '/pages'], ['设置', 'recall', '/settings']),
      tab('查找', 'search', ['查找', 'recall', '/search']),
    ],
  },
  {
    id: 'console',
    name: '个人控制台',
    icon: 'gauge',
    hue: 'slate',
    tabs: [
      tab(
        '总览',
        'layout-grid',
        ['总览', 'home', '/#/'],
        ['应用', 'home', '/#/apps'],
        ['流程', 'home', '/#/flows'],
        ['请求追踪', 'home', '/#/requests'],
        ['后台任务', 'home', '/#/jobs'],
        ['定时任务', 'home', '/#/schedules'],
        ['约定', 'home', '/#/agreements'],
        ['事项', 'home', '/#/items'],
      ),
      tab('服务器', 'server', ['概览', 'fleet', '/#/'], ['资源', 'fleet', '/#/resources']),
      tab(
        '模型',
        'bot',
        ['概览', 'model-router', '/#/', '/#/overview'],
        ['请求', 'model-router', '/#/requests'],
        ['试运行', 'model-router', '/#/playground'],
      ),
      tab(
        '存储',
        'database',
        ['概览', 'storage', '/#overview', '/'],
        ['密钥', 'storage', '/#keys'],
        ['活动', 'storage', '/#activity'],
        ['备份', 'home', '/#/backups'],
      ),
      tab('用量', 'chart-column', ['用量', 'home', '/#/usage']),
      tab('发布', 'rocket', ['发布', 'home', '/#/releases']),
    ],
  },
];

/** The suite an app belongs to, or undefined for an app of its own. */
export function suiteOf(app: string): Suite | undefined {
  return SUITES.find((suite) => suite.tabs.some((item) => [item, ...item.pages].some((each) => each.app === app)));
}

const publicApp = (id: string): ShellApp => {
  const app = APPS.find((candidate) => candidate.id === id);
  if (app === undefined) throw new Error(`unknown app ${id}`);
  return app;
};

/** A suite's group: its apps'. */
const groupOf = (suite: Suite): ShellApp['group'] => publicApp((suite.tabs[0] as SuiteTab).app).group;

/** Apps the switcher does not list: 个人控制台 › 应用 opens the component site. */
const UNLISTED: ReadonlySet<string> = new Set(['ui']);

/** A row of the switcher: an app of its own, or a suite, which opens its first tab. */
export type SwitcherRow = Pick<ShellApp, 'id' | 'name' | 'icon' | 'hue' | 'group'> & {
  readonly href: string;
};

/** The switcher's rows by group: each suite once, where the first of its apps was, and every app outside them. */
export function switcherRows(apps: readonly ShellApp[], here: { readonly hostname: string }): readonly SwitcherRow[] {
  const seen = new Set<string>();
  const rows: SwitcherRow[] = [];
  for (const app of apps) {
    const suite = suiteOf(app.id);
    const row = suite ?? app;
    if (UNLISTED.has(app.id) || seen.has(row.id)) continue;
    seen.add(row.id);
    const first = suite?.tabs[0];
    rows.push({
      id: row.id,
      name: row.name,
      icon: row.icon,
      hue: row.hue,
      group: app.group,
      href: first === undefined ? appUrl(app, here) : appUrl(publicApp(first.app), here, first.path),
    });
  }
  return rows;
}

/** What the switcher's button shows on a page of `app`: its suite, or itself. */
export function switcherCurrent(apps: readonly ShellApp[], app: string): Omit<SwitcherRow, 'href'> {
  const own = apps.find((candidate) => candidate.id === app);
  if (own === undefined) throw new Error(`unknown app ${app}`);
  const suite = suiteOf(app);
  return suite === undefined ? own : { ...suite, group: groupOf(suite) };
}

export interface SuiteLink {
  readonly label: string;
  /** The page's path on its app: what a router on the same app navigates to. */
  readonly path: string;
  /** True when the page is on the app drawing the link: follow `path` in the app; otherwise open `href`. */
  readonly sameApp: boolean;
  /** `path` on the same app, else the page's full https address. */
  readonly href: string;
  /** The tab or page the current address belongs to. */
  readonly current: boolean;
}

export interface SuiteNav {
  readonly suite: Suite;
  readonly tabs: readonly (SuiteLink & { readonly icon: IconName })[];
  /** The current tab's pages, or none (a one-page tab, or an address outside every tab). */
  readonly pages: readonly SuiteLink[];
  /** The current tab's label, for the pages row's accessible name. */
  readonly tab: string | null;
  /** The browser tab's title: the page (unless it is the tab's first), the tab, the suite. */
  readonly title: string;
}

/** The route of an app that routes by the part after `#`: `/#/usage` for `#/usage?days=7`, `/#/` for none. */
export function hashRoute(here: { readonly hash: string }): string {
  const [hash = ''] = here.hash.split('?', 1);
  return `/${hash === '' || hash === '#' ? '#/' : hash}`;
}

function matches(item: SuitePage, app: string, route: string): boolean {
  if (item.app !== app) return false;
  return [item.path, ...(item.also ?? [])].some(
    (path) => route === path || (!path.endsWith('/') && route.startsWith(`${path}/`)),
  );
}

/**
 * The suite's rows as `app` draws them at `route` (its path, or hashRoute() for an app that routes by the hash): every
 * tab, the current one marked, and the current tab's pages. `here` is the page's `location`.
 */
export function suiteNav(app: string, route: string, here: { readonly hostname: string }): SuiteNav {
  const suite = suiteOf(app);
  if (suite === undefined) throw new Error(`${app} is in no suite`);
  const link = (item: SuitePage, current: boolean): SuiteLink => ({
    label: item.label,
    path: item.path,
    sameApp: item.app === app,
    href: item.app === app ? item.path : appUrl(publicApp(item.app), here, item.path),
    current,
  });
  const pagesOf = (item: SuiteTab): readonly SuitePage[] => (item.pages.length === 0 ? [item] : item.pages);
  const current = suite.tabs.find((item) => pagesOf(item).some((each) => matches(each, app, route)));
  const shown = current === undefined ? undefined : pagesOf(current).find((each) => matches(each, app, route));
  const second = current !== undefined && shown !== pagesOf(current)[0] ? shown?.label : undefined;
  return {
    suite,
    tabs: suite.tabs.map((item) => ({ ...link(item, item === current), icon: item.icon })),
    pages: (current?.pages ?? []).map((each) => link(each, each === shown)),
    tab: current?.label ?? null,
    title: [second, current?.label, suite.name].filter((part) => part !== undefined).join(' · '),
  };
}
