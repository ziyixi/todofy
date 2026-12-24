import { SuiteBar } from '@ziyixi/ui-shell/react';
import { RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import type { HomeView as HomeViewData, ShellFields } from '../../worker/src/api-types.ts';
import { useOpsInbox, useRefreshHome, useRegistry, useView } from './api/queries';
import { AttentionStrip } from './components/AttentionStrip';
import { AttentionFeedback, AttentionProvider } from './components/AttentionActions';
import { ownerWaiting } from './components/OpsCards';
import { errorMessage, PageAge, PageUnread, ReadAgain, ViewLoading } from './components/PageRead';
import { StorageRestore } from './components/StorageRestore';
import { Button, useNow } from './components/ui';
import { browserTimeZone, formatRelative, refreshDeclinedText, refreshWaitText } from './lib/format';
import type { Reg } from './lib/registry';
import { TAB_VIEW, useRoute, type Route } from './router';
import { AppsView } from './views/AppsView';
import { BackupsView } from './views/BackupsView';
import { JobsView } from './views/JobsView';
import { ReleasesView } from './views/ReleasesView';
import { CloudflareView } from './views/CloudflareView';
import { FlowsView } from './views/FlowsView';
import { ItemsView } from './views/ItemsView';
import { OverviewView } from './views/OverviewView';
import { RequestsView } from './views/RequestsView';
import { SchedulesView } from './views/SchedulesView';

/** When the shown data was last produced by a tick or an owner refresh. */
function dataAt(shell: ShellFields): string | null {
  const { last_tick_at: tick, last_refresh_at: refresh } = shell.refresh;
  if (tick && refresh) return new Date(tick) > new Date(refresh) ? tick : refresh;
  return tick ?? refresh;
}

export function App() {
  const route = useRoute();
  const now = useNow();
  const registry = useRegistry();
  const tab = route.view;
  const page = tab === 'apps' && route.app !== undefined ? route.app : null;
  // The list of apps reads the home view (every entry's level) and the Cloudflare view (its requests); one app's page the
  // ops view (its status) too; 总览 all three, for its small cards.
  const shellView = tab === 'apps' && page === null ? 'home' : TAB_VIEW[tab];
  const home = useView('home', shellView === 'home' || page !== null);
  const flows = useView('flows', shellView === 'flows');
  const cloudflare = useView('cloudflare', shellView === 'cloudflare' || tab === 'apps' || tab === 'home');
  const ops = useView('ops', shellView === 'ops' || tab === 'home');
  const inbox = useOpsInbox(tab === 'items');
  const views = { home, flows, cloudflare, ops };
  const active = views[shellView];
  // The strip never says 全部正常 over what the inbox has for the owner; an item that
  // only waits for Home to close it (its condition recovered, a security item too) asks nothing, so it does not count.
  const owner = inbox.data ? ownerWaiting(inbox.data) : undefined;
  const shell: ShellFields | undefined = active.data;
  const [pageAge, setPageAge] = useState<string | null>();
  const age = pageAge === undefined && shell !== undefined ? dataAt(shell) : (pageAge ?? null);
  const main = useRef<HTMLElement>(null);
  const firstView = useRef(true);

  useEffect(() => {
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
      <SuiteBar
        app="home"
        route={tab === 'home' ? '/#/' : `/#/${tab}`}
        count={owner && { path: '/#/items', many: owner.count, words: `${String(owner.count)} 件等你` }}
      >
        <TopRefresh at={age} home={home.data} now={now} />
      </SuiteBar>

      <AttentionFeedback />
      <main id="main" ref={main} tabIndex={-1} aria-busy={active.isFetching}>
        {registry.data ? (
          <PageAge.Provider value={setPageAge}>
            <Page
              route={route}
              page={page}
              registry={registry.data}
              views={views}
              active={active}
              inbox={inbox}
              owner={owner}
              now={now}
            />
          </PageAge.Provider>
        ) : (
          <PageUnread query={registry} failed="无法加载页面配置" />
        )}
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

/** Over the shown tab: that its view could not be read, or not again. */
function ViewUnread({ route, active, inbox, now }: Pick<TabContentProps, 'route' | 'active' | 'inbox' | 'now'>) {
  if (active.isError && !active.data) return <PageUnread query={active} failed="无法加载数据" />;
  // One item stands on its own answer and 总览 on one more, which they speak for themselves.
  if (route.view === 'home' || (route.view === 'items' && route.item !== undefined)) return null;
  // 事项 stands on the inbox too.
  const shown = route.view === 'items' && !active.isError ? inbox : active;
  return <ReadAgain query={shown} at={shown.data?.generated_at} now={now} />;
}

/** The shown tab, with its view's load failure if any. */
function TabContent({ route, page, registry, views, active, inbox, owner, now }: TabContentProps) {
  const { home, flows, cloudflare, ops } = views;
  const tab = route.view;
  const shell: ShellFields | undefined = active.data;
  return (
    <>
      <ViewUnread route={route} active={active} inbox={inbox} now={now} />
      {tab === 'home' ? (
        <OverviewView
          reg={registry}
          around={{ home, cloudflare: cloudflare.data, ops: ops.data }}
          now={now}
        />
      ) : tab === 'items' ? (
        <ItemsView
          registry={registry}
          item={route.item}
          state={route.state}
          domain={route.domain}
          inbox={inbox}
          reminders={{
            count: shell?.attention.items.length ?? 0,
            body: shell === undefined ? null : <AttentionStrip reg={registry} shell={shell} now={now} owner={owner} />,
          }}
          now={now}
        />
      ) : tab === 'apps' ? (
        <AppsView
          registry={registry}
          app={page}
          home={home.data}
          homeFailed={home.isError}
          ops={ops.data}
          cloudflare={cloudflare.data}
          now={now}
        />
      ) : active.isPending ? (
        <ViewLoading />
      ) : null}
      {tab === 'apps' && page === 'storage' && route.batch !== undefined ? (
        <StorageRestore key={route.batch} batch={route.batch} />
      ) : null}
      {tab === 'flows' && flows.data ? (
        <FlowsView registry={registry} flows={flows.data} focus={route.flow} focusStage={route.stage} now={now} />
      ) : null}
      {tab === 'usage' && cloudflare.data ? (
        <CloudflareView registry={registry} cloudflare={cloudflare.data} focus={route.script} now={now} />
      ) : null}
      {tab === 'backups' && ops.data ? <BackupsView registry={registry} ops={ops.data} now={now} /> : null}
    </>
  );
}

/**
 * 定时任务 reads the assistant's records by itself, 请求追踪 the trace store's, 后台任务 the applications' and 发布
 * the ledger, and start at their facts line; the others are Home's views.
 */
function Page(props: TabContentProps) {
  const { route, registry, now } = props;
  switch (route.view) {
    case 'requests':
      return <RequestsView registry={registry} route={route} now={now} />;
    case 'jobs':
      return <JobsView registry={registry} now={now} />;
    case 'releases':
      return <ReleasesView registry={registry} now={now} />;
    case 'schedules':
      return <SchedulesView rhythm={route.rhythm} now={now} />;
    default:
      return <TabContent {...props} />;
  }
}

/**
 * 刷新: re-reads the app statuses and probes now (RefreshHomeView, which the Worker answers with fresh
 * data at most once a minute), then the visible view. Disabled until the Worker's window opens.
 */
function TopRefresh({
  at,
  home,
  now,
}: {
  /** From when the shown data is; null while that is not known. */
  at: string | null;
  home: HomeViewData | undefined;
  now: Date;
}) {
  const refresh = useRefreshHome();
  const [message, setMessage] = useState<string | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  const nextAt = home ? new Date(home.refresh.next_refresh_at).getTime() : 0;
  const waiting = nextAt > Math.max(clock, now.getTime());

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
