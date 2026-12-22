import { useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { SuiteBar } from '@ziyixi/ui-shell/react';
import { toWire } from '@ziyixi/proto/wire-json';
import type { FleetStatus } from '@ziyixi/proto/fleet/ui/v1/fleet_ui_service_wire';
import { FleetStatusSchema, ListNodesResponseSchema } from '@ziyixi/proto/fleet/ui/v1/fleet_ui_service_pb';
import { client } from './api.ts';
import { Overview } from './Overview.tsx';
import { ResourcesView } from './ResourcesView.tsx';
import { serverApps } from './server.ts';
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
  // The overview shows only with a snapshot, so the status has been read: its time is the overview's now.
  const now = status.dataUpdatedAt;

  return (
    <>
      <SuiteBar app="fleet" route={view === 'resources' ? '/#/resources' : '/#/'}>
        <button type="button" disabled={fetching} onClick={() => void queryClient.refetchQueries({ type: 'active' })}>
          刷新状态
        </button>
      </SuiteBar>
      <main>
        {view === 'resources' ? (
          <ResourcesView nodes={nodes.data ?? []} apps={apps} loading={nodes.isPending} failed={nodes.isError} />
        ) : (
          <>
            {status.error && <p role="alert">读不到状态。登录过期时请刷新页面；下面若有内容，是之前读到的。</p>}
            {!snapshot && !status.error && <p role="status">正在读取状态…</p>}
            {snapshot && <Overview view={snapshot} nodes={nodes.data} nodesError={nodes.isError} now={now} />}
          </>
        )}
      </main>
    </>
  );
}
