import { useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query';
import type { MouseEvent } from 'react';
import { appName, hashRoute } from '@ziyixi/ui-shell';
import { SuiteBar } from '@ziyixi/ui-shell/react';
import { RpcStatusError } from '@ziyixi/proto/http-client';
import type { Overview } from '@ziyixi/proto/newsletter/ui/v1/overview_wire';
import { read, REFETCH_MS } from './api.ts';
import { SHAPES, time } from './format.ts';
import { BackupPage } from './Backup.tsx';
import { IssuesPage } from './Issues.tsx';
import { ModelsPage } from './Models.tsx';
import { OverviewPage } from './Overview.tsx';
import { IssuePage } from './Reader.tsx';
import { useRoute, type Route } from './route.ts';
import { RunPage } from './RunDetail.tsx';
import { RunsPage } from './Runs.tsx';
import { SourcesPage } from './Sources.tsx';
import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-kit/kit.css';
import '@ziyixi/ui-charts/charts.css';
import '@ziyixi/ui-shell/shell.css';
import './style.css';

/** What the console knows about its connection to Newsletter, from the overview read. */
export type Link =
  'checking' | 'connected' | 'not_configured' | 'unavailable' | 'signed_out' | 'unreachable' | 'failed';

/**
 * The connection state of an overview read. The Worker answers NOT_CONFIGURED when it has no Newsletter origin or no
 * login to forward, UNAVAILABLE when Newsletter, its host or the tunnel does not answer, and UNAUTHORIZED when the
 * login it got is not the owner's. When fetch itself fails (a TypeError) the page cannot tell an expired Access login,
 * whose redirect to the login page the client refuses to follow, from a lost network, so it names both, as Home does.
 */
export function linkOf(pending: boolean, error: unknown): Link {
  if (pending) return 'checking';
  if (error === null || error === undefined) return 'connected';
  if (error instanceof RpcStatusError) {
    if (error.status.reason === 'NOT_CONFIGURED') return 'not_configured';
    if (error.status.reason === 'UNAVAILABLE') return 'unavailable';
    if (error.status.reason === 'UNAUTHORIZED') return 'signed_out';
    return 'failed';
  }
  return error instanceof TypeError ? 'unreachable' : 'failed';
}

/** Why a later overview read failed, in the notices' words, said above what the earlier read showed (as Home does). */
const FAILED_REFRESH: Readonly<Partial<Record<Link, string>>> = {
  not_configured: '控制台尚未接通 Newsletter 引擎',
  unavailable: '无法连接 Newsletter 引擎',
  signed_out: '登录已过期，请刷新页面',
  unreachable: '无法连接控制台，或登录已过期',
};

function Notice({ link }: { link: Exclude<Link, 'connected'> }) {
  const fleet = <a href={import.meta.env.VITE_FLEET_URL}>{appName('fleet')}</a>;
  const home = <a href={import.meta.env.VITE_HOME_URL}>{appName('home')}</a>;
  switch (link) {
    case 'checking':
      return (
        <p role="status" className="muted">
          正在连接 Newsletter 引擎…
        </p>
      );
    case 'not_configured':
      return (
        <>
          <h2>
            <span className="mark none" aria-hidden="true">
              {SHAPES.none}
            </span>
            尚未接通
          </h2>
          <p>控制台已就位，但还不能把读取转给 Newsletter 引擎：它的地址未配置，或这次请求没有可以转交的登录。</p>
        </>
      );
    case 'unavailable':
      return (
        <>
          <h2>
            <span className="mark bad" aria-hidden="true">
              {SHAPES.bad}
            </span>
            无法连接 Newsletter 引擎
          </h2>
          <p>主机、隧道或正在进行的发布都会造成这种情况。思源笔记里的存档仍可阅读。</p>
          <p className="muted">
            主机与发布状态见 {fleet}，各项服务见 {home}。
          </p>
        </>
      );
    case 'signed_out':
      return (
        <>
          <h2>
            <span className="mark warn" aria-hidden="true">
              {SHAPES.warn}
            </span>
            登录已过期
          </h2>
          <p>请刷新页面，重新通过 Cloudflare Access 登录。</p>
        </>
      );
    case 'unreachable':
      return (
        <>
          <h2>
            <span className="mark warn" aria-hidden="true">
              {SHAPES.warn}
            </span>
            无法连接控制台，或登录已过期
          </h2>
          <p>请检查网络后刷新页面；登录过期时，刷新会打开 Cloudflare Access 的登录页。</p>
        </>
      );
    case 'failed':
      return (
        <>
          <h2>
            <span className="mark warn" aria-hidden="true">
              {SHAPES.warn}
            </span>
            无法读取
          </h2>
          <p>控制台未能读取 Newsletter 引擎的回答，稍后再试。</p>
        </>
      );
  }
}

/**
 * The skip link moves focus to the page's content without following its href: the location hash names the page
 * (route.ts), and #main would read as the overview.
 */
function skipToMain(event: MouseEvent<HTMLAnchorElement>): void {
  event.preventDefault();
  document.getElementById('main')?.focus();
}

function Page({ route, overview }: { route: Route; overview: Overview }) {
  switch (route.page) {
    case 'overview':
      return <OverviewPage overview={overview} open={route.open} />;
    case 'issues':
      return <IssuesPage key={`${route.topic ?? ''}/${route.month ?? ''}`} {...route} />;
    case 'issue':
      return (
        <IssuePage
          key={route.id}
          id={route.id}
          view={route.view}
          latest={overview.latest_edition?.issue_date?.slice(0, 7)}
        />
      );
    case 'runs':
      return <RunsPage {...route} overview={overview} />;
    case 'run':
      return <RunPage key={route.id} id={route.id} part={route.part} />;
    case 'sources':
      return <SourcesPage {...route} overview={overview} />;
    case 'models':
      return <ModelsPage {...route} overview={overview} />;
    case 'backup':
      return <BackupPage day={route.day} />;
  }
}

/** The suite's bar with the time of the data and 刷新. */
function AppBar({
  generated,
  fetching,
  refresh,
}: {
  readonly generated: string | undefined;
  readonly fetching: boolean;
  readonly refresh: () => void;
}) {
  return (
    <SuiteBar app="newsletter-console" route={hashRoute(window.location)}>
      {generated ? (
        <p className="muted data-time">
          数据时间 <time dateTime={generated}>{time(generated)}</time>
        </p>
      ) : null}
      <button type="button" disabled={fetching} onClick={refresh}>
        {fetching ? '正在刷新' : '刷新'}
      </button>
    </SuiteBar>
  );
}

export function App() {
  const route = useRoute();
  const queryClient = useQueryClient();
  const fetching = useIsFetching() > 0;
  const overview = useQuery({
    queryKey: ['overview'],
    queryFn: read.overview,
    refetchInterval: REFETCH_MS,
    refetchOnWindowFocus: true,
  });
  const link = linkOf(overview.isPending && overview.fetchStatus !== 'idle', overview.data ? null : overview.error);
  // Another panel may still be showing its last good response even though the overview refreshed.
  const active = queryClient
    .getQueryCache()
    .findAll({ type: 'active' })
    .map((query) => query.state)
    .filter((state) => state.dataUpdatedAt > 0)
    .sort((a, b) => a.dataUpdatedAt - b.dataUpdatedAt);
  const stale = active.find((state) => state.status === 'error');
  const failedRefresh = stale ? (FAILED_REFRESH[linkOf(false, stale.error)] ?? '无法读取') : null;
  const generated = active[0] ? new Date(active[0].dataUpdatedAt).toISOString() : overview.data?.generate_time;

  return (
    <>
      <a className="skip" href="#main" onClick={skipToMain}>
        跳到正文
      </a>
      <AppBar
        generated={generated}
        fetching={fetching}
        refresh={() => void queryClient.refetchQueries({ type: 'active' })}
      />
      <div className="frame">
        <h1 className="visually-hidden">每日简报</h1>
        {failedRefresh ? (
          <p className="notice refresh-failed" role="status">
            刷新失败：{failedRefresh}。下方保留{' '}
            {time(stale ? new Date(stale.dataUpdatedAt).toISOString() : generated, true)} 读取的记录。
          </p>
        ) : null}
        <main id="main" tabIndex={-1}>
          {link === 'connected' && overview.data ? (
            <Page route={route} overview={overview.data} />
          ) : (
            <section className={`card state${link === 'unavailable' ? ' wide' : ''}`} aria-live="polite">
              <Notice link={link === 'connected' ? 'checking' : link} />
            </section>
          )}
        </main>
      </div>
    </>
  );
}
