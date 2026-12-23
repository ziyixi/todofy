import { useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { SuiteBar } from '@ziyixi/ui-shell/react';
import { toWire } from '@ziyixi/proto/wire-json';
import type { FleetStatus } from '@ziyixi/proto/fleet/ui/v1/fleet_ui_service_wire';
import { FleetStatusSchema, ListNodesResponseSchema } from '@ziyixi/proto/fleet/ui/v1/fleet_ui_service_pb';
import { client } from './api.ts';
import { OldNotice } from './details/shared.tsx';
import { Overview } from './Overview.tsx';
import { time } from './format.ts';
import { nodeFreshness } from './metrics.ts';
import { ResourcesView } from './ResourcesView.tsx';
import { MINUTE, serverApps } from './server.ts';
import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-shell/shell.css';
import '@ziyixi/ui-kit/kit.css';
import '@ziyixi/ui-charts/charts.css';
import './style.css';

type View = 'overview' | 'resources';
const viewOf = (hash: string): View => (hash.startsWith('#/resources') ? 'resources' : 'overview');

/** Hash routing: no Worker route per view, and a reload keeps the tab. */
function useView(): View {
  const [view, setView] = useState(() => viewOf(window.location.hash));
  useEffect(() => {
    const update = (): void => setView(viewOf(window.location.hash));
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  return view;
}

/** The time the page speaks from: that of its last read, and the clock's from when the next one, a minute later, failed. */
function useNow(readAt: number): number {
  const [clock, setClock] = useState(readAt);
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), MINUTE);
    return () => clearInterval(timer);
  }, []);
  return clock - readAt > 1.5 * MINUTE ? clock : readAt;
}

/** What the server said of the report's age, `later` than when it said so; by its own clock, not this device's. */
function freshnessNow(snapshot: FleetStatus, later: number): FleetStatus['freshness'] {
  const said = Date.parse(snapshot.generate_time ?? '');
  return Number.isFinite(said) ? nodeFreshness(snapshot.receive_time, said + later) : snapshot.freshness;
}

export function App() {
  const view = useView();
  const queryClient = useQueryClient();
  const fetching = useIsFetching() > 0;
  const status = useQuery({
    queryKey: ['fleetStatus'],
    queryFn: () => client.getFleetStatus({ name: 'fleetStatus' }),
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  });
  const nodes = useQuery({
    queryKey: ['nodes'],
    queryFn: async () => toWire(ListNodesResponseSchema, await client.listNodes({})).nodes ?? [],
    refetchInterval: 60_000,
  });
  const { data } = status;
  const snapshot: FleetStatus | null = useMemo(() => (data ? toWire(FleetStatusSchema, data) : null), [data]);
  const apps = useMemo(() => serverApps(snapshot?.report), [snapshot]);
  const readAt = status.dataUpdatedAt;
  const now = useNow(readAt);
  const freshness = snapshot === null ? undefined : freshnessNow(snapshot, now - readAt);
  const shown = useMemo(() => (snapshot === null ? null : { ...snapshot, freshness }), [snapshot, freshness]);

  return (
    <>
      <SuiteBar app="fleet" route={view === 'resources' ? '/#/resources' : '/#/'}>
        <button type="button" disabled={fetching} onClick={() => void queryClient.refetchQueries({ type: 'active' })}>
          刷新状态
        </button>
      </SuiteBar>
      <main>
        {view === 'resources' ? (
          <>
            {shown?.report && shown.freshness !== 'fresh' && <OldNotice view={shown} now={now} />}
            <ResourcesView nodes={nodes.data ?? []} apps={apps} loading={nodes.isPending} failed={nodes.isError} />
          </>
        ) : (
          <>
            {status.error && (
              <p role="alert">
                读不到状态。登录过期时请刷新页面{shown && `；下面是 ${time(new Date(readAt).toISOString())} 读到的`}。
              </p>
            )}
            {!shown && !status.error && <p role="status">正在读取状态…</p>}
            {shown && <Overview view={shown} nodes={nodes.data} nodesError={nodes.isError} now={now} readAt={readAt} />}
          </>
        )}
      </main>
    </>
  );
}
