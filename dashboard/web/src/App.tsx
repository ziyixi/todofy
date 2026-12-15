import { mountAppSwitcher } from '@ziyixi/ui-shell';
import { RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import type { HomeView as HomeViewData, ShellFields } from '../../worker/src/api-types.ts';
import { ApiError } from './api/client';
import { useOpsInbox, useRefreshHome, useRegistry, useView } from './api/queries';
import { AttentionStrip } from './components/AttentionStrip';
import { AttentionFeedback, AttentionProvider } from './components/AttentionActions';
import { ownerWaiting } from './components/OpsCards';
import { TabBar, tabLabel } from './components/TabBar';
import { Button, Notice, useNow } from './components/ui';
import { browserTimeZone, formatRelative, refreshDeclinedText, refreshWaitText } from './lib/format';
import type { Reg } from './lib/registry';
import { TAB_VIEW, useRoute, type Route, type TabId } from './router';
import { AppsView } from './views/AppsView';
import { BackupsView } from './views/BackupsView';
import { ReleasesView } from './views/ReleasesView';
import { CloudflareView } from './views/CloudflareView';
import { FlowsView } from './views/FlowsView';
import { HomeView } from './views/HomeView';
import { ItemsView } from './views/ItemsView';

/** Home's name in its bar: the shared app switcher (@ziyixi/ui-shell), which opens every owner app. */
function Brand() {
  const slot = useRef<HTMLDivElement>(null);
  useEffect(() => (slot.current ? mountAppSwitcher(slot.current, { current: 'home' }) : undefined), []);
  return <div className="brand" ref={slot} />;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.requestId ? `${error.message}（请求 ${error.requestId}）` : error.message;
  return '加载失败，请稍后重试';
}

/** When the shown data was last produced by a tick or an owner refresh. */
function dataAt(shell: ShellFields): string | null {
  const { last_tick_at: tick, last_refresh_at: refresh } = shell.refresh;
  if (tick && refresh) return new Date(tick) > new Date(refresh) ? tick : refresh;
  return tick ?? refresh;
}

/** The tab bar's counts: the shell's, and the inbox items waiting for the owner on 事项. */
function tabBadges(shell: ShellFields | undefined, waiting: number): Record<TabId, number> {
  return {
    home: shell?.badges.home ?? 0,
    items: waiting,
    apps: shell?.badges.ops ?? 0,
    usage: shell?.badges.cloudflare ?? 0,
    backups: 0,
    releases: 0,
    flows: shell?.badges.flows ?? 0,
  };
}

export function App() {
  const route = useRoute();
  const now = useNow();
  const registry = useRegistry();
  const tab = route.view;
  const page = tab === 'apps' && route.app !== undefined ? route.app : null;
  // The list of apps reads the home view (every entry's level and number); one app's page the ops view (its status),
  // and the home and Cloudflare views for its number and its usage.
  const shellView = tab === 'apps' && page === null ? 'home' : TAB_VIEW[tab];
  const home = useView('home', shellView === 'home' || page !== null);
  const flows = useView('flows', shellView === 'flows');
  const cloudflare = useView('cloudflare', shellView === 'cloudflare' || page !== null);
  const ops = useView('ops', shellView === 'ops');
  const inbox = useOpsInbox(tab === 'home' || tab === 'items');
  const views = { home, flows, cloudflare, ops };
  const active = views[shellView];
  // The strip never says 全部正常 over what the inbox has for the owner (the badge's count, the same read); an item that
  // only waits for Home to close it (its condition recovered, a security item too) asks nothing, so neither counts it.
  const owner = inbox.data ? ownerWaiting(inbox.data) : undefined;
  const shell: ShellFields | undefined = active.data;
  const badges = tabBadges(shell, owner?.count ?? 0);
  const main = useRef<HTMLElement>(null);
  const firstView = useRef(true);

  useEffect(() => {
    document.title = tab === 'home' ? '个人控制台' : `${tabLabel(tab)} · 个人控制台`;
    if (firstView.current) {
      firstView.current = false;
      return;
    }
    // A tab change is a page change for keyboard and screen-reader users: start at the new view.
    main.current?.focus({ preventScroll: true });
    window.scrollTo?.({ top: 0 });
  }, [tab, page]);

  function skipToMain(event: MouseEvent<HTMLAnchorElement>) {
    // The hash is the router's: move focus without changing it.
    event.preventDefault();
    main.current?.focus();
  }

  return (
    <AttentionProvider attention={shell?.attention}>
      <a className="skip-link" href="#main" onClick={skipToMain}>
        跳到主要内容
      </a>
      <header className="topbar">
        <div className="topbar-inner">
          <Brand />
          <TabBar current={tab} badges={badges} />
          <TopRefresh shell={shell} home={home.data} now={now} />
        </div>
      </header>

      <AttentionFeedback />
      <main id="main" ref={main} tabIndex={-1} aria-busy={active.isFetching}>
        {registry.isPending ? <ViewLoading /> : null}
        {registry.isError && !registry.data ? (
          <div className="load-error">
            <Notice tone="danger" alert>
              无法加载页面配置：{errorMessage(registry.error)}
            </Notice>
            <Button onClick={() => void registry.refetch()}>重试</Button>
          </div>
        ) : null}
        {registry.data ? (
          <TabContent
            route={route}
            page={page}
            registry={registry.data}
            views={views}
            active={active}
            inbox={inbox}
            owner={owner}
            now={now}
          />
        ) : null}
      </main>

      <footer className="footer small muted">
        <span>时区：浏览器本地（{browserTimeZone()}）</span>
        {registry.data ? <span>构建 {registry.data.build.slice(0, 7)}</span> : null}
        <span>Cloudflare 用量为整个账户</span>
      </footer>
    </AttentionProvider>
  );
}

/** The view queries of the tabs. */
interface ViewQueries {
  home: ReturnType<typeof useView<'home'>>;
  flows: ReturnType<typeof useView<'flows'>>;
  cloudflare: ReturnType<typeof useView<'cloudflare'>>;
  ops: ReturnType<typeof useView<'ops'>>;
}

/** What the shown tab's content reads: the route, the registry, the views' and the inbox's queries. */
interface TabContentProps {
  route: Route;
  /** The app whose page is shown, or null. */
  page: string | null;
  registry: Reg;
  views: ViewQueries;
  /** The view the shown tab's shell is read from. */
  active: ViewQueries[keyof ViewQueries];
  inbox: ReturnType<typeof useOpsInbox>;
  owner: ReturnType<typeof ownerWaiting> | undefined;
  now: Date;
}

/** The shown tab under the attention strip, with its view's load failure if any. */
function TabContent({ route, page, registry, views, active, inbox, owner, now }: TabContentProps) {
  const { home, flows, cloudflare, ops } = views;
  const tab = route.view;
  const shell: ShellFields | undefined = active.data;
  return (
    <>
      {shell ? (
        <AttentionStrip key={tab} reg={registry} shell={shell} now={now} owner={owner} full={tab === 'home'} />
      ) : null}
      {active.isError && active.data ? (
        <Notice tone="warn" alert>
          自动更新失败：{errorMessage(active.error)}。下面显示的是 {formatRelative(active.data.generated_at, now)}{' '}
          的数据。
        </Notice>
      ) : null}
      {active.isError && !active.data ? (
        <div className="load-error">
          <Notice tone="danger" alert>
            无法加载{tabLabel(tab)}数据：{errorMessage(active.error)}
          </Notice>
          <Button onClick={() => void active.refetch()}>重试</Button>
        </div>
      ) : null}
      {tab === 'home' ? (
        <HomeView registry={registry} home={home.data} failed={home.isError && !home.data} inbox={inbox} now={now} />
      ) : tab === 'items' ? (
        <ItemsView registry={registry} item={route.item} state={route.state} inbox={inbox.data} now={now} />
      ) : tab === 'apps' ? (
        <AppsView
          registry={registry}
          app={page}
          home={home.data}
          ops={ops.data}
          cloudflare={cloudflare.data}
          now={now}
        />
      ) : active.isPending ? (
        <ViewLoading />
      ) : null}
      {tab === 'flows' && flows.data ? (
        <FlowsView registry={registry} flows={flows.data} focus={route.flow} focusStage={route.stage} now={now} />
      ) : null}
      {tab === 'usage' && cloudflare.data ? (
        <CloudflareView registry={registry} cloudflare={cloudflare.data} focus={route.script} now={now} />
      ) : null}
      {tab === 'backups' && ops.data ? <BackupsView registry={registry} ops={ops.data} now={now} /> : null}
      {tab === 'releases' && home.data ? <ReleasesView registry={registry} now={now} /> : null}
    </>
  );
}

function ViewLoading() {
  return (
    <div className="view-loading" role="status">
      <span className="visually-hidden">正在加载</span>
      <div className="skeleton-block" aria-hidden="true" />
      <div className="skeleton-block" aria-hidden="true" />
    </div>
  );
}

/**
 * 刷新: re-reads the app statuses and probes now (RefreshHomeView, which the Worker answers with fresh
 * data at most once a minute), then the visible view. Disabled until the Worker's window opens.
 */
function TopRefresh({
  shell,
  home,
  now,
}: {
  shell: ShellFields | undefined;
  home: HomeViewData | undefined;
  now: Date;
}) {
  const refresh = useRefreshHome();
  const [message, setMessage] = useState<string | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  const nextAt = home ? new Date(home.refresh.next_refresh_at).getTime() : 0;
  const waiting = nextAt > Math.max(clock, now.getTime());
  const at = shell ? dataAt(shell) : null;

  // Re-enable the button exactly when the Worker's one-per-minute refresh window opens.
  useEffect(() => {
    const delay = nextAt - Date.now();
    if (delay <= 0) return;
    const timer = window.setTimeout(() => setClock(Date.now()), delay + 50);
    return () => window.clearTimeout(timer);
  }, [nextAt]);

  const wait =
    waiting && home ? refreshWaitText(home.refresh.next_refresh_at, new Date(Math.max(clock, now.getTime()))) : null;

  function run() {
    // Inside the Worker's window the button stays focusable and says why nothing happens.
    if (wait !== null) {
      setMessage(`${wait}。`);
      return;
    }
    setMessage(null);
    refresh.mutate(undefined, {
      onSuccess: (fresh) =>
        setMessage(
          fresh.refresh.refreshed ? '已刷新。' : refreshDeclinedText(fresh.refresh.next_refresh_at, new Date()),
        ),
      onError: (error) => setMessage(`刷新失败：${errorMessage(error)}`),
    });
  }

  return (
    <div className="top-refresh">
      {/* The data age is always shown (design §3.4: the strip does not repeat it). */}
      <span id="refresh-note" className="small muted top-age">
        {at ? (
          <>
            <span className="top-age-word">数据 </span>
            <time dateTime={at}>{formatRelative(at, now)}</time>
          </>
        ) : null}
      </span>
      {wait !== null ? (
        <span id="refresh-wait" className="visually-hidden">
          {wait}
        </span>
      ) : null}
      <Button
        onClick={run}
        disabled={refresh.isPending}
        aria-disabled={wait !== null ? true : undefined}
        aria-label="刷新"
        aria-describedby={wait !== null ? 'refresh-note refresh-wait' : 'refresh-note'}
        title={wait ?? undefined}
        className="btn-refresh"
      >
        <RefreshCw size={16} aria-hidden="true" className={refresh.isPending ? 'spin' : undefined} />
        <span className="btn-refresh-label">{refresh.isPending ? '正在刷新…' : '刷新'}</span>
      </Button>
      <p className="small refresh-message" role="status" aria-live="polite">
        {message}
      </p>
    </div>
  );
}
