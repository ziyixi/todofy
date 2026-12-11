/**
 * The 邮件 suite: 邮件 › 收件, 邮件 › 摘要 and 邮件 › 分拣 are three apps on three hosts that do one job, so they share
 * one tab row (收件箱 · 摘要 · 日报 · 分拣 · 投递 · 运行) and, under a tab with more than one page, one row of its pages.
 * Each app draws the rows with its own links from `mailSuite()`: a page on the same app is a path its router follows,
 * a page on another app a full https address in the zone of the page (appUrl). Data only: no DOM, no framework.
 */
import { APPS, appUrl } from './apps.ts';

export type MailSuiteApp = 'mail-hero' | 'todofy' | 'mailsort';

export interface SuitePage {
  readonly label: string;
  readonly app: MailSuiteApp;
  /** Where the link opens on its app. */
  readonly path: string;
  /** Paths on its app that also count as this page (a message under 收件箱); `path` always does. */
  readonly also?: readonly string[];
}

export interface SuiteTab extends SuitePage {
  /** The tab's pages, in order; none when the tab is one page. */
  readonly pages: readonly SuitePage[];
}

/**
 * The suite's tabs, in order: what each opens and its pages (运行 last: each app's health and settings). A tab drawn by
 * an app that has one of its pages opens that page instead (运行 on 邮件 › 分拣 opens 分拣设置).
 */
export const MAIL_SUITE: readonly SuiteTab[] = [
  { label: '收件箱', app: 'mail-hero', path: '/inbox', also: ['/messages'], pages: [] },
  {
    label: '摘要',
    app: 'todofy',
    path: '/attention',
    pages: [
      { label: '关注', app: 'todofy', path: '/attention' },
      { label: '事件', app: 'todofy', path: '/events' },
    ],
  },
  { label: '日报', app: 'todofy', path: '/digest', pages: [] },
  {
    label: '分拣',
    app: 'mailsort',
    path: '/overview',
    pages: [
      { label: '概览', app: 'mailsort', path: '/overview', also: ['/review'] },
      { label: '分级', app: 'mailsort', path: '/labels' },
    ],
  },
  {
    label: '投递',
    app: 'mail-hero',
    path: '/dashboard',
    pages: [
      { label: '概览', app: 'mail-hero', path: '/dashboard' },
      { label: '记录', app: 'mail-hero', path: '/deliveries' },
      { label: 'Webhook 目标', app: 'mail-hero', path: '/endpoints' },
    ],
  },
  {
    label: '运行',
    app: 'todofy',
    path: '/health',
    pages: [
      { label: '摘要健康', app: 'todofy', path: '/health', also: ['/more'] },
      { label: '模型预算', app: 'todofy', path: '/budget' },
      { label: '摘要设置', app: 'todofy', path: '/setup' },
      { label: '收件设置', app: 'mail-hero', path: '/settings', also: ['/setup'] },
      { label: '分拣设置', app: 'mailsort', path: '/settings' },
    ],
  },
];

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
  readonly tabs: readonly SuiteLink[];
  /** The current tab's pages, or none (a one-page tab, or an address outside every tab). */
  readonly pages: readonly SuiteLink[];
  /** The current tab's label, for the pages row's accessible name. */
  readonly tab: string | null;
}

function matches(page: SuitePage, app: MailSuiteApp, pathname: string): boolean {
  if (page.app !== app) return false;
  return [page.path, ...(page.also ?? [])].some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

function pageUrl(page: SuitePage, here: { readonly hostname: string }): string {
  const app = APPS.find((candidate) => candidate.id === page.app);
  if (app === undefined) throw new Error(`unknown app ${page.app}`);
  return appUrl(app, here, page.path);
}

/**
 * The suite's rows as `app` draws them at `pathname` (its router's path, `/` already resolved to the app's first page):
 * every tab, the current one marked, and the current tab's pages. `here` is the page's `location`.
 */
export function mailSuite(app: MailSuiteApp, pathname: string, here: { readonly hostname: string }): SuiteNav {
  const link = (page: SuitePage, current: boolean): SuiteLink => ({
    label: page.label,
    path: page.path,
    sameApp: page.app === app,
    href: page.app === app ? page.path : pageUrl(page, here),
    current,
  });
  const currentTab = MAIL_SUITE.find(
    (tab) => matches(tab, app, pathname) || tab.pages.some((page) => matches(page, app, pathname)),
  );
  // A tab whose pages span the suite (运行) opens its first page on this app: each app's own run page is one step away.
  const opens = (tab: SuiteTab): SuitePage => tab.pages.find((page) => page.app === app) ?? tab;
  return {
    tabs: MAIL_SUITE.map((tab) => ({ ...link(opens(tab), tab === currentTab), label: tab.label })),
    pages: currentTab === undefined ? [] : currentTab.pages.map((page) => link(page, matches(page, app, pathname))),
    tab: currentTab?.label ?? null,
  };
}
