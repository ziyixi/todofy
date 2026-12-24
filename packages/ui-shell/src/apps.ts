/**
 * The owner apps the switcher lists, with one name each (the name the app's own bar, tab title and Home use), and the
 * owner's public site. The rows are generated from each app's app.toml: its `domain` (the group), its
 * `[platform.switcher]` (its order inside the group, and whether it stands under 更多) and its entry (`name`, `icon`,
 * `accent`, and the host and path of its page): run python3 tools/service-catalog/catalog.py.
 * .github/scripts/test_ui_shell_apps.py checks them against the apps' own files and reads one app per line. Only the
 * subdomain is stored: a page builds the link from its own zone (appUrl), so no absolute URL enters a bundle (the apps'
 * same-origin dist checks). The private apps are never named here: their rows reach a page at run time (rows.ts).
 */
import type { Hue } from '@ziyixi/ui-tokens';
import type { IconName } from './icon-paths.ts';

/** The groups the owner manages the apps by, in order: the catalog's domains (docs/service-catalog.md "Domains"). */
// prettier-ignore
export const GROUPS = [
  // BEGIN service-catalog domains
  { id: 'work', name: '做事' },
  { id: 'mail', name: '邮件' },
  { id: 'info', name: '信息' },
  { id: 'money', name: '钱' },
  { id: 'platform', name: '平台' },
  // END service-catalog domains
] as const;

export type AppGroup = (typeof GROUPS)[number]['id'];

export interface ShellApp {
  /** The app.toml entry id. */
  readonly id: string;
  readonly name: string;
  readonly group: AppGroup;
  readonly icon: IconName;
  readonly hue: Hue;
  /** The app's subdomain in the owner zone. */
  readonly host: string;
  /** Its owner page on that host. */
  readonly path: string;
  /**
   * Its place inside the group (app.toml `[platform.switcher] order`, 0 to 99). A row without one comes after the
   * ordered rows of its group.
   */
  readonly order?: number;
  /** In the switcher's second part, 更多, among what is opened now and then (app.toml `[platform.switcher] more`). */
  readonly more?: true;
  /** A public site, not an owner app: it has no switcher that leads back, so the switcher opens it in a new tab. */
  readonly site?: true;
}

// prettier-ignore
export const APPS: readonly ShellApp[] = [
  // BEGIN service-catalog switcher
  { id: 'tasks', name: '任务', group: 'work', icon: 'list-checks', hue: 'green', host: 'tasks', path: '/', order: 1 },
  { id: 'flows', name: '自动化', group: 'work', icon: 'workflow', hue: 'blue', host: 'flows', path: '/', order: 2, more: true },
  { id: 'mail-hero', name: '邮件 › 收件', group: 'mail', icon: 'mail', hue: 'blue', host: 'mail-hero', path: '/', order: 2 },
  { id: 'todofy', name: '邮件 › 摘要', group: 'mail', icon: 'list-checks', hue: 'green', host: 'todofy', path: '/', order: 3 },
  { id: 'mailsort', name: '邮件 › 分拣', group: 'mail', icon: 'mail', hue: 'teal', host: 'sort', path: '/', order: 4 },
  { id: 'newsletter-console', name: '每日简报', group: 'info', icon: 'newspaper', hue: 'amber', host: 'news', path: '/', order: 1 },
  { id: 'recall', name: '浏览记录', group: 'info', icon: 'notebook-pen', hue: 'violet', host: 'recall', path: '/', order: 6 },
  { id: 'watch', name: '网页监视', group: 'info', icon: 'eye', hue: 'blue', host: 'watch', path: '/', order: 7 },
  { id: 'books', name: '书架', group: 'info', icon: 'notebook-pen', hue: 'amber', host: 'books', path: '/', order: 8 },
  { id: 'piano', name: '练琴', group: 'info', icon: 'music', hue: 'violet', host: 'piano', path: '/', order: 9, more: true },
  { id: 'money', name: '钱的流向', group: 'money', icon: 'gauge', hue: 'teal', host: 'money', path: '/', order: 2 },
  { id: 'home', name: '个人控制台', group: 'platform', icon: 'gauge', hue: 'slate', host: 'home', path: '/', order: 1 },
  { id: 'fleet', name: '服务器', group: 'platform', icon: 'server', hue: 'slate', host: 'fleet', path: '/', order: 2 },
  { id: 'model-router', name: '模型路由', group: 'platform', icon: 'gauge', hue: 'green', host: 'models', path: '/', order: 3 },
  { id: 'storage', name: '存储', group: 'platform', icon: 'database', hue: 'slate', host: 'storage', path: '/', order: 4 },
  { id: 'website', name: '个人网站', group: 'platform', icon: 'globe', hue: 'violet', host: 'www', path: '/', order: 5, more: true, site: true },
  { id: 'ui', name: '组件库', group: 'platform', icon: 'notebook-pen', hue: 'teal', host: 'ui', path: '/', order: 6, more: true },
  { id: 'links', name: '短链接', group: 'platform', icon: 'link', hue: 'slate', host: 's', path: '/_/', order: 8, more: true },
  { id: 'api', name: '程序入口', group: 'platform', icon: 'gauge', hue: 'teal', host: 'api', path: '/', order: 9, more: true },
  { id: 'memory', name: '记忆', group: 'platform', icon: 'notebook-pen', hue: 'blue', host: 'memory', path: '/', order: 10, more: true },
  // END service-catalog switcher
];

/**
 * Where an app opens, in the zone of the page that links to it (`home.example.org` links to `tasks.example.org`).
 * `here` is the page's `location` in a browser, or the request URL on a server that renders the switcher; `path`, a page
 * of the app other than its owner page.
 */
export function appUrl(app: ShellApp, here: { readonly hostname: string }, path: string = app.path): string {
  const labels = here.hostname.split('.');
  const zone = labels.length > 2 ? labels.slice(1).join('.') : here.hostname;
  return `https://${app.host}.${zone}${path}`;
}

/** An app's one name, for its bar and its tab title (`页 · 应用`). */
export function appName(id: string, extra: readonly ShellApp[] = []): string {
  const app = [...APPS, ...extra].find((candidate) => candidate.id === id);
  if (app === undefined) throw new Error(`unknown app ${id}`);
  return app.name;
}
