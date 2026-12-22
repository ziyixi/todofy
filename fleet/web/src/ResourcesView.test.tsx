import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromWire } from '@ziyixi/proto/wire-json';
import {
  SummarizeNodeMetricsRequest_Range as Range,
  SummarizeNodeMetricsResponseSchema,
} from '@ziyixi/proto/fleet/ui/v1/fleet_ui_service_pb';
import type { HostReport } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import type { Node } from '@ziyixi/proto/fleet/ui/v1/node_wire';
import { client } from './api.ts';
import { ResourcesView } from './ResourcesView.tsx';
import { serverApps } from './server.ts';
import { daySummary, INVENTORY, NODE } from './test/nodes.ts';

const APPS = serverApps({ workload_inventory: INVENTORY } as unknown as HostReport);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function show(nodes: Node[], summary: unknown = daySummary(), failed = false) {
  const spy = vi
    .spyOn(client, 'summarizeNodeMetrics')
    .mockResolvedValue(fromWire(SummarizeNodeMetricsResponseSchema, summary).message);
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={query}>
      <ResourcesView nodes={nodes} apps={APPS} loading={false} failed={failed} />
    </QueryClientProvider>,
  );
  return spy;
}

describe('the longer history', () => {
  it('explains an empty server instead of drawing empty charts', () => {
    const spy = show([]);
    expect(screen.getByRole('heading', { name: '还没有收到用量' })).toBeVisible();
    expect(spy).not.toHaveBeenCalled();
  });
  it('does not mistake an unreadable list for an empty one', () => {
    show([], daySummary(), true);
    expect(screen.getByRole('alert')).toHaveTextContent('读不到服务器列表');
    expect(screen.queryByRole('heading')).toBeNull();
  });
  it('draws every metric and one line per app, and leaves out apps without a reading', async () => {
    show([NODE]);
    for (const title of ['CPU', '负载', '内存', '磁盘', '网络', '各应用的 CPU', '各应用的内存']) {
      expect(await screen.findByRole('region', { name: title })).toBeVisible();
    }
    const summary = daySummary();
    cleanup();
    show([NODE], { ...summary, series: summary.series.filter((s) => !s.metric.startsWith('workload_')) });
    expect(await screen.findByRole('region', { name: 'CPU' })).toBeVisible();
    expect(screen.queryByRole('region', { name: '各应用的 CPU' })).toBeNull();
  });
  it('reads the chosen range, from the keyboard too', async () => {
    const user = userEvent.setup();
    const spy = show([NODE]);
    await user.click(await screen.findByRole('button', { name: '30 天' }));
    expect(screen.getByRole('button', { name: '30 天' })).toHaveAttribute('aria-pressed', 'true');
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ range: Range.MONTH }));
    await user.keyboard('{Tab}{Enter}');
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ range: Range.HALF_YEAR }));
  });
  it('lets the owner choose among several servers', async () => {
    const user = userEvent.setup();
    const spy = show([NODE, { ...NODE, name: 'nodes/edge' }]);
    await user.click(await screen.findByRole('button', { name: /^服务器/ }));
    await user.click(screen.getByRole('option', { name: 'edge' }));
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'nodes/edge' }));
  });
});
