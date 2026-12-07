/** The shell has overview, fixed priority labels and settings; legacy review stays at /review. */
import { Mode, ServiceStatus_AuthState, type ServiceStatus } from '@ziyixi/proto/mailsort/ui/v2/status_pb'
import { appName, mountAppSwitcher } from '@ziyixi/ui-shell'
import { api } from './api.ts'
import { chip, emptyState } from './components.ts'
import { el } from './dom.ts'
import { MODE_NAMES, relative } from './format.ts'
import { renderLabels } from './views/labels.ts'
import { renderOverview } from './views/overview.ts'
import { renderReview } from './views/review.ts'
import { renderSettings } from './views/settings.ts'

/** What the views need from the browser, replaceable in tests. */
export interface Host {
  readonly now: () => number
  readonly confirm: (message: string) => boolean
}

const browserHost: Host = {
  now: () => Date.now(),
  confirm: (message) => window.confirm(message),
}

export interface ViewContext {
  readonly main: HTMLElement
  readonly host: Host
  readonly go: (path: string) => void
  /** The service status of this page view (the header's), loaded once per navigation. */
  readonly status: () => Promise<ServiceStatus>
  /** Reads the status again and repaints the header (after a choice that changes the mode or the queue). */
  readonly refreshStatus: () => void
  /** Runs `cleanup` when the page is left (a view's document listeners). */
  readonly onLeave: (cleanup: () => void) => void
}

type View = (ctx: ViewContext) => Promise<void>

const TABS: readonly (readonly [string, string, View])[] = [
  ['/overview', '概览', renderOverview],
  ['/labels', '分级', renderLabels],
  ['/settings', '设置', renderSettings],
]

/** The status line's parts: mode, Gmail grant and the next background check (not the model batch). */
function statusParts(status: ServiceStatus, now: number): HTMLElement[] {
  const mode = status.effectiveMode
  const badge = chip(MODE_NAMES[mode] ?? '—', mode === Mode.LIVE ? 'accent' : mode === Mode.OFF ? 'warn' : 'muted')
  const gmail =
    status.authState === ServiceStatus_AuthState.OK
      ? el('span', {}, `Gmail ✓ ${status.writeScope ? '可写' : '只读'}`)
      : el('span', { class: 'problem' }, status.authState === ServiceStatus_AuthState.FAILED ? 'Gmail 授权失效' : status.authState === ServiceStatus_AuthState.NOT_CONFIGURED ? 'Gmail 未授权' : 'Gmail 未连接')
  const next = status.nextAlarmTime === undefined ? null : el('span', {}, `下次 Gmail 维护 ${relative(status.nextAlarmTime, now)}`)
  return [badge, gmail, ...(next === null ? [] : [next])]
}

/** Mounts the UI into `root` and renders the current path; resolves when the first view has rendered. */
export function mountApp(root: HTMLElement, host: Host = browserHost): Promise<void> {
  const main = el('main', { id: 'view' })
  const nav = el('nav', { class: 'pc-tabs tabs', 'aria-label': '页面' })
  const line = el('p', { class: 'status-line' })
  const toastBox = el('div', { id: 'toast', class: 'toast', role: 'status', 'aria-live': 'polite', hidden: true })
  // The shared app bar: the app switcher in place of the name, the tabs, the status line on the right.
  const brand = el('span', { class: 'pc-switcher' })
  root.replaceChildren(
    el('header', { class: 'pc-appbar top' }, el('div', { class: 'pc-appbar-inner' }, brand, nav, el('div', { class: 'pc-appbar-end' }, line))),
    main,
    toastBox,
  )
  mountAppSwitcher(brand, { current: 'mailsort' })

  // Set by refreshStatus, which every render calls before its view.
  let status!: Promise<ServiceStatus>
  let leaving: (() => void)[] = []

  // Keep the same tab elements so keyboard focus survives navigation.
  const tabs = TABS.map(([target, label]) => {
    const link = el('a', { href: target, class: 'pc-tab' }, label)
    link.addEventListener('click', (event) => {
      event.preventDefault()
      go(target)
    })
    return [target, link] as const
  })
  nav.append(...tabs.map(([, link]) => link))
  const paintNav = () => {
    const here = window.location.pathname === '/' ? '/overview' : window.location.pathname
    for (const [target, link] of tabs) {
      if (target === here) link.setAttribute('aria-current', 'page')
      else link.removeAttribute('aria-current')
    }
    // "概览 · 邮件 › 分拣": the page, then the app, as every app names its browser tab.
    const page = TABS.find(([target]) => target === here)?.[1] ?? (here === '/review' ? '待审记录' : null)
    document.title = page === null ? appName('mailsort') : `${page} · ${appName('mailsort')}`
  }
  const refreshStatus = () => {
    status = api.getServiceStatus({ name: 'serviceStatus' })
    status.then(
      (answer) => {
        line.replaceChildren(...statusParts(answer, host.now()))
        paintNav()
      },
      () => {
        line.replaceChildren(el('span', { class: 'problem' }, '状态读取失败'))
      },
    )
  }

  const render = async (): Promise<void> => {
    for (const cleanup of leaving) cleanup()
    leaving = []
    refreshStatus()
    paintNav()
    main.replaceChildren()
    const path = window.location.pathname
    const view = path === '/' ? renderOverview : path === '/review' ? renderReview : TABS.find(([target]) => target === path)?.[2]
    if (view === undefined) {
      main.append(emptyState('找不到这个页面'))
      return
    }
    await view(ctx)
  }
  const go = (path: string) => {
    window.history.pushState(null, '', path)
    void render()
  }
  const ctx: ViewContext = {
    main,
    host,
    go,
    status: () => status,
    refreshStatus,
    onLeave: (cleanup) => {
      leaving.push(cleanup)
    },
  }
  window.addEventListener('popstate', () => {
    void render()
  })
  return render()
}
