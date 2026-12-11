import { BellRing, Ellipsis, Gauge, HeartPulse, Inbox, Newspaper, Settings, TriangleAlert } from 'lucide-react';
import { appName, mailSuite, mountAppSwitcher, type SuiteLink } from '@ziyixi/ui-shell';
import { type ComponentType, useEffect, useRef } from 'react';
import { Link, Outlet, useLocation } from 'react-router';
import { ApiError } from '../api/client';
import { useOverview } from '../api/queries';
import { StatusBanner } from './StatusBanner';

interface NavItem {
  to: string;
  label: string;
  Icon: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;
  description?: string;
}

const ATTENTION: NavItem = { to: '/attention', label: '关注', Icon: BellRing };
const EVENTS: NavItem = { to: '/events', label: '事件', Icon: Inbox };
const DIGEST: NavItem = { to: '/digest', label: '日报', Icon: Newspaper };
export const MORE_ITEMS: NavItem[] = [
  { to: '/budget', label: '预算', Icon: Gauge, description: '模型 token 与外部请求' },
  { to: '/health', label: '健康', Icon: HeartPulse, description: '部署版本、运行开关与进行中的事件' },
  { to: '/setup', label: '设置', Icon: Settings, description: 'Mail Hero 接入、密钥状态与 Access' },
];
const MORE: NavItem = { to: '/more', label: '更多', Icon: Ellipsis };
/** This app's pages by name, for the browser tab's title; the tabs themselves are the 邮件 suite's (mailSuite). */
const TABS: NavItem[] = [ATTENTION, EVENTS, DIGEST, ...MORE_ITEMS];

function Count({ value }: { value: number | undefined }) {
  if (!value) return null;
  return (
    <span className="tab-count" aria-label={`${value} 个需关注`}>
      {value > 99 ? '99+' : value}
    </span>
  );
}

/** One link of the 邮件 suite's rows: a page of this app through the router, another app's page by its address. */
function SuiteTabLink({ link, className, count }: { link: SuiteLink; className: string; count?: number | undefined }) {
  const current = link.current ? 'page' : undefined;
  const body = (
    <>
      {link.label}
      <Count value={count} />
    </>
  );
  return link.sameApp ? (
    <Link to={link.path} className={className} aria-current={current}>
      {body}
    </Link>
  ) : (
    <a href={link.href} className={className} aria-current={current}>
      {body}
    </a>
  );
}

/** The shared app switcher in place of the app's name: one click to every owner app. */
function Brand() {
  const slot = useRef<HTMLSpanElement>(null);
  useEffect(() => (slot.current ? mountAppSwitcher(slot.current, { current: 'todofy' }) : undefined), []);
  return <span ref={slot} className="pc-switcher" />;
}

/** "关注 · 邮件 › 摘要": the page, then the app, as every app names its browser tab. */
function pageTitle(pathname: string): string {
  const page = [...TABS, MORE].find((item) => pathname === item.to || pathname.startsWith(`${item.to}/`));
  return page ? `${page.label} · ${appName('todofy')}` : appName('todofy');
}

function OverviewFailure({ error }: { error: unknown }) {
  const failure = error instanceof ApiError ? error : null;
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
  );
}

export function Shell() {
  const overview = useOverview();
  const { pathname } = useLocation();
  const attention = overview.data?.attentionCount;
  const suite = mailSuite('todofy', pathname, window.location);

  useEffect(() => {
    document.title = pageTitle(pathname);
  }, [pathname]);

  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        跳到主要内容
      </a>
      <header className="pc-appbar">
        <div className="pc-appbar-inner">
          <Brand />
          <nav className="pc-tabs app-tabs" aria-label="主导航">
            {suite.tabs.map((link) => (
              <SuiteTabLink
                key={link.label}
                link={link}
                className="pc-tab"
                count={link.path === ATTENTION.to && link.sameApp ? attention : undefined}
              />
            ))}
          </nav>
        </div>
      </header>
      {suite.pages.length > 0 ? (
        <nav className="pc-subtabs" aria-label={`${suite.tab}的页面`}>
          <div className="pc-subtabs-inner">
            {suite.pages.map((link) => (
              <SuiteTabLink
                key={link.label}
                link={link}
                className="pc-subtab"
                count={link.path === ATTENTION.to && link.sameApp ? attention : undefined}
              />
            ))}
          </div>
        </nav>
      ) : null}
      <div className="main-column">
        {overview.isError && !overview.data ? (
          <OverviewFailure error={overview.error} />
        ) : (
          <StatusBanner overview={overview.data} />
        )}
        <main id="main" tabIndex={-1}>
          <Outlet />
        </main>
      </div>
    </div>
  );
}
