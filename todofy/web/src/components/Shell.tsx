import { BellRing, Ellipsis, Gauge, HeartPulse, Inbox, Newspaper, Settings, TriangleAlert } from 'lucide-react'
import { appName, mountAppSwitcher } from '@ziyixi/ui-shell'
import { type ComponentType, useEffect, useRef } from 'react'
import { NavLink, Outlet, useLocation } from 'react-router'
import { ApiError } from '../api/client'
import { useOverview } from '../api/queries'
import { StatusBanner } from './StatusBanner'

interface NavItem {
  to: string
  label: string
  Icon: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>
  description?: string
}

const ATTENTION: NavItem = { to: '/attention', label: '关注', Icon: BellRing }
const EVENTS: NavItem = { to: '/events', label: '事件', Icon: Inbox }
const DIGEST: NavItem = { to: '/digest', label: '日报', Icon: Newspaper }
export const MORE_ITEMS: NavItem[] = [
  { to: '/budget', label: '预算', Icon: Gauge, description: '模型 token 与外部请求' },
  { to: '/health', label: '健康', Icon: HeartPulse, description: '部署版本、运行开关与进行中的事件' },
  { to: '/setup', label: '设置', Icon: Settings, description: 'Mail Hero 接入、密钥状态与 Access' },
]
const MORE: NavItem = { to: '/more', label: '更多', Icon: Ellipsis }
/** The app bar's tabs from 720 px: the three phone tabs, then what 更多 holds on a phone. */
const TABS: NavItem[] = [ATTENTION, EVENTS, DIGEST, ...MORE_ITEMS]

function Count({ value }: { value: number | undefined }) {
  if (!value) return null
  return (
    <span className="nav-count" aria-label={`${value} 个需关注`}>
      {value > 99 ? '99+' : value}
    </span>
  )
}

function Item({ item, count, active }: { item: NavItem; count?: number | undefined; active?: boolean }) {
  const { Icon } = item
  return (
    <NavLink
      to={item.to}
      className={({ isActive }) => ['nav-item', isActive || active ? 'active' : ''].join(' ')}
      aria-current={active ? 'page' : undefined}
    >
      <span className="nav-icon">
        <Icon size={20} aria-hidden={true} />
        {count !== undefined ? <Count value={count} /> : null}
      </span>
      <span className="nav-label">{item.label}</span>
    </NavLink>
  )
}

function Tab({ item, count }: { item: NavItem; count?: number | undefined }) {
  return (
    <NavLink to={item.to} className="pc-tab">
      {item.label}
      {count ? (
        <span className="tab-count" aria-label={`${count} 个需关注`}>
          {count > 99 ? '99+' : count}
        </span>
      ) : null}
    </NavLink>
  )
}

/** The shared app switcher in place of the app's name: one click to every owner app. */
function Brand() {
  const slot = useRef<HTMLSpanElement>(null)
  useEffect(() => (slot.current ? mountAppSwitcher(slot.current, { current: 'todofy' }) : undefined), [])
  return <span ref={slot} className="pc-switcher" />
}

/** "关注 · 邮件 › 摘要": the page, then the app, as every app names its browser tab. */
function pageTitle(pathname: string): string {
  const page = [...TABS, MORE].find((item) => pathname === item.to || pathname.startsWith(`${item.to}/`))
  return page ? `${page.label} · ${appName('todofy')}` : appName('todofy')
}

function OverviewFailure({ error }: { error: unknown }) {
  const failure = error instanceof ApiError ? error : null
  return (
    <div className="status-banner" role="status">
      <p className="notice tone-warn">
        <TriangleAlert size={18} aria-hidden="true" />
        <span>
          <strong>无法取得运行状态</strong>
          {failure ? (
            <>
              错误码 <code>{failure.reason}</code>
              {failure.requestId ? (
                <>
                  ，请求 ID <code>{failure.requestId}</code>
                </>
              ) : null}
            </>
          ) : null}
        </span>
      </p>
    </div>
  )
}

export function Shell() {
  const overview = useOverview()
  const { pathname } = useLocation()
  const attention = overview.data?.attentionCount
  const inMore = pathname === MORE.to || MORE_ITEMS.some((item) => pathname.startsWith(item.to))

  useEffect(() => {
    document.title = pageTitle(pathname)
  }, [pathname])

  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        跳到主要内容
      </a>
      <header className="pc-appbar">
        <div className="pc-appbar-inner">
          <Brand />
          <nav className="pc-tabs app-tabs" aria-label="主导航">
            {TABS.map((item) => (
              <Tab key={item.to} item={item} count={item === ATTENTION ? attention : undefined} />
            ))}
          </nav>
        </div>
      </header>
      <div className="main-column">
        {overview.isError && !overview.data ? <OverviewFailure error={overview.error} /> : <StatusBanner overview={overview.data} />}
        <main id="main" tabIndex={-1}>
          <Outlet />
        </main>
      </div>
      <nav className="tabbar" aria-label="主导航">
        <Item item={ATTENTION} count={attention} />
        <Item item={EVENTS} />
        <Item item={DIGEST} />
        <Item item={MORE} active={inMore} />
      </nav>
    </div>
  )
}
