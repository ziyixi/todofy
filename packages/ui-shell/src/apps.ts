/**
 * The owner apps the switcher lists, with one name each (the name the app's own bar, tab title and Home use).
 * Order inside a group is the switcher's order. `name`, `icon` and `hue` equal its app.toml entry (`name`, `icon`, `accent`)
 * and `host` in the owner zone is one of its Worker's Custom Domains: .github/scripts/test_ui_shell_apps.py checks
 * them all. Keep one app per line in this shape; that check reads this file. Only the subdomain is stored: a page
 * builds the link from its own zone (appUrl), so no absolute URL enters a bundle (the apps' same-origin dist checks).
 */
import type { Hue } from '@ziyixi/ui-tokens'
import type { IconName } from './icon-paths.ts'

export type AppGroup = 'daily' | 'research' | 'ops'

export interface ShellApp {
  /** The app.toml entry id. */
  readonly id: string
  readonly name: string
  readonly group: AppGroup
  readonly icon: IconName
  readonly hue: Hue
  /** The app's subdomain in the owner zone. */
  readonly host: string
  /** Its owner page on that host. */
  readonly path: string
}

export const GROUPS: readonly { readonly id: AppGroup; readonly name: string }[] = [
  { id: 'daily', name: '日常' },
  { id: 'research', name: '研究' },
  { id: 'ops', name: '运维' },
]

export const APPS: readonly ShellApp[] = [
  { id: 'tasks', name: '任务', group: 'daily', icon: 'list-checks', hue: 'green', host: 'tasks', path: '/' },
  { id: 'mail-hero', name: '邮件 › 收件', group: 'daily', icon: 'mail', hue: 'blue', host: 'mail-hero', path: '/' },
  { id: 'todofy', name: '邮件 › 摘要', group: 'daily', icon: 'list-checks', hue: 'green', host: 'todofy', path: '/' },
  { id: 'mailsort', name: '邮件 › 分拣', group: 'daily', icon: 'mail', hue: 'teal', host: 'sort', path: '/' },
  { id: 'newsletter-console', name: '每日简报', group: 'daily', icon: 'newspaper', hue: 'amber', host: 'news', path: '/' },
  { id: 'recall', name: '浏览记录', group: 'daily', icon: 'notebook-pen', hue: 'violet', host: 'recall', path: '/' },
  { id: 'watch', name: '网页监视', group: 'daily', icon: 'eye', hue: 'blue', host: 'watch', path: '/' },
  { id: 'links', name: '短链接', group: 'daily', icon: 'link', hue: 'slate', host: 's', path: '/_/' },
  { id: 'home', name: '个人控制台', group: 'ops', icon: 'gauge', hue: 'slate', host: 'home', path: '/' },
  { id: 'fleet', name: '服务器', group: 'ops', icon: 'server', hue: 'slate', host: 'fleet', path: '/' },
  { id: 'model-router', name: '模型路由', group: 'ops', icon: 'gauge', hue: 'green', host: 'models', path: '/' },
  { id: 'storage', name: '存储', group: 'ops', icon: 'database', hue: 'slate', host: 'storage', path: '/' },
]

/**
 * Where an app opens, in the zone of the page that links to it (`home.example.org` links to `tasks.example.org`).
 * `here` is the page's `location` in a browser, or the request URL on a server that renders the switcher; `path`, a page
 * of the app other than its owner page.
 */
export function appUrl(app: ShellApp, here: { readonly hostname: string }, path: string = app.path): string {
  const labels = here.hostname.split('.')
  const zone = labels.length > 2 ? labels.slice(1).join('.') : here.hostname
  return `https://${app.host}.${zone}${path}`
}

/** An app's one name, for its bar and its tab title (`页 · 应用`). */
export function appName(id: string, extra: readonly ShellApp[] = []): string {
  const app = [...APPS, ...extra].find((candidate) => candidate.id === id)
  if (app === undefined) throw new Error(`unknown app ${id}`)
  return app.name
}
