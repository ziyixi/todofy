import { useEffect, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, Navigate, Route, Routes, useLocation } from 'react-router';
import { Activity, Boxes, ChevronDown, CircleAlert } from 'lucide-react';
import { appName, mailSuite, mountAppSwitcher, type SuiteLink } from '@ziyixi/ui-shell';
import type { ActiveAlert } from '@ziyixi/proto/mailhero/ui/v2/settings_pb';
import { overviewQuery, settingsQuery } from '../api/queries';
import { alertLabel, attentionAlerts, isCritical, isEndpointAlert } from '../components/alerts';
import { CopyButton, formatBytes } from '../components/UI';
import InboxPage from '../pages/InboxPage';
import MessagePage from '../pages/MessagePage';
import DeliveriesPage from '../pages/DeliveriesPage';
import DeliveryPage from '../pages/DeliveryPage';
import EndpointsPage from '../pages/EndpointsPage';
import SettingsPage from '../pages/SettingsPage';
import SetupPage from '../pages/SetupPage';
import DashboardPage from '../pages/DashboardPage';

/** This app's pages by name, for the browser tab's title; the tabs themselves are the 邮件 suite's (mailSuite). */
const navItems = [
  { to: '/dashboard', label: '投递概览' },
  { to: '/inbox', label: '收件箱' },
  { to: '/deliveries', label: '投递记录' },
  { to: '/endpoints', label: 'Webhook 目标' },
  { to: '/settings', label: '设置' },
];

/** The tab a path belongs to: a message opens under 收件箱, the setup guide has none of its own. */
function pageName(pathname: string): string | undefined {
  if (pathname.startsWith('/messages')) return '收件箱';
  if (pathname.startsWith('/setup')) return '接入指引';
  return navItems.find((item) => pathname.startsWith(item.to))?.label;
}

/** One link of the 邮件 suite's rows: a page of this app through the router, another app's page by its address. */
function SuiteTabLink({
  link,
  className,
  children,
}: {
  link: SuiteLink;
  className: string;
  children?: React.ReactNode;
}) {
  const current = link.current ? 'page' : undefined;
  return link.sameApp ? (
    <Link to={link.path} className={className} aria-current={current}>
      {link.label}
      {children}
    </Link>
  ) : (
    <a href={link.href} className={className} aria-current={current}>
      {link.label}
      {children}
    </a>
  );
}

/** The shared app switcher in place of the app's name: one click to every owner app. */
function Brand() {
  const slot = useRef<HTMLSpanElement>(null);
  useEffect(() => (slot.current ? mountAppSwitcher(slot.current, { current: 'mail-hero' }) : undefined), []);
  return <span ref={slot} className="pc-switcher" />;
}

// Rides on the shared five-minute overview poll; it adds no D1 reads of its own.
function AlertStrip({ active }: { active?: readonly ActiveAlert[] }) {
  const alerts = attentionAlerts(active);
  if (!alerts.length) return null;
  return (
    <div className={`alert-strip ${alerts.some(isCritical) ? 'critical' : ''}`} role="status">
      <CircleAlert size={16} />
      <span>{alerts.map((alert) => alertLabel(alert.code)).join(' · ')}</span>
      {alerts.some((alert) => isEndpointAlert(alert.code)) && <Link to="/endpoints">处理目标</Link>}
      <Link to="/settings">查看提醒</Link>
    </div>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const settings = useQuery(settingsQuery);
  // The one overview poll (every five minutes, shared by every page through its query key): a few indexed D1 reads.
  const overview = useQuery({ ...overviewQuery, refetchInterval: 300_000, refetchIntervalInBackground: false });
  const receiveAddress = settings.data?.receiveAddress || overview.data?.receiveAddress;
  const isPaused = settings.data?.effectiveSendPaused;
  const page = pageName(location.pathname);
  const suite = mailSuite('mail-hero', location.pathname, window.location);
  const failed = overview.data?.failedDeliveryCount;

  // "收件箱 · 邮件 › 收件": the page, then the app, as every app names its browser tab.
  useEffect(() => {
    document.title = page ? `${page} · ${appName('mail-hero')}` : appName('mail-hero');
  }, [page]);

  return (
    <div className="app-shell">
      <header className="pc-appbar top">
        <div className="pc-appbar-inner">
          <Brand />
          <nav className="pc-tabs" aria-label="主导航">
            {suite.tabs.map((link) => (
              <SuiteTabLink key={link.label} link={link} className="pc-tab">
                {link.label === '投递' && !!failed && (
                  <span className="tab-count" aria-label={`${failed} 次投递失败`}>
                    {failed}
                  </span>
                )}
              </SuiteTabLink>
            ))}
          </nav>
          <div className="pc-appbar-end">
            {isPaused && (
              <Link to="/settings" className="topbar-pause">
                <span className="pause-dot" />
                投递已暂停
              </Link>
            )}
            {receiveAddress ? (
              <div className="address-pill">
                <span className="address-dot" />
                <code>{receiveAddress}</code>
                <CopyButton value={receiveAddress} label="复制地址" />
              </div>
            ) : (
              <Link to="/setup" className="address-loading">
                检查收信地址 <ChevronDown size={15} />
              </Link>
            )}
          </div>
        </div>
      </header>
      {suite.pages.length > 0 && (
        <nav className="pc-subtabs" aria-label={`${suite.tab}的页面`}>
          <div className="pc-subtabs-inner">
            {suite.pages.map((link) => (
              <SuiteTabLink key={link.label} link={link} className="pc-subtab" />
            ))}
          </div>
        </nav>
      )}
      <main className="main-content" data-density="compact">
        <AlertStrip active={overview.data?.activeAlerts} />
        {(overview.data?.warnings?.length || 0) > 0 && (
          <div className="warning-banner">
            <Activity size={17} />
            <span>{overview.data?.warnings?.join(' · ')}</span>
            <Link to="/settings">查看状态</Link>
          </div>
        )}
        {children}
      </main>
      <footer className="page-footer">
        <span>你的邮件保存在私有邮件存储中</span>
        <span>
          {overview.data ? `已用 ${formatBytes(overview.data.logicalBytes)}` : appName('mail-hero')}
          <span className="footer-divider">·</span>
          <Link to="/setup">接入帮助</Link>
        </span>
      </footer>
    </div>
  );
}

export default function App() {
  return (
    <Shell>
      <Routes>
        <Route path="/" element={<Navigate to="/dashboard" replace />} />
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/inbox" element={<InboxPage />} />
        <Route path="/messages/:id" element={<MessagePage />} />
        <Route path="/deliveries" element={<DeliveriesPage />} />
        <Route path="/deliveries/:id" element={<DeliveryPage />} />
        <Route path="/endpoints" element={<EndpointsPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/setup" element={<SetupPage />} />
        <Route
          path="*"
          element={
            <div className="not-found">
              <Boxes size={37} />
              <h1>找不到这个页面</h1>
              <p>地址可能已经改变。</p>
              <Link className="button button-primary" to="/inbox">
                返回收件箱
              </Link>
            </div>
          }
        />
      </Routes>
    </Shell>
  );
}
