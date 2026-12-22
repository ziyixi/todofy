import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromWire } from '@ziyixi/proto/wire-json';
import {
  FleetStatusSchema,
  ListJobRunsResponseSchema,
  ListNodesResponseSchema,
  SummarizeNodeMetricsRequest_Range as Range,
  SummarizeNodeMetricsResponseSchema,
} from '@ziyixi/proto/fleet/ui/v1/fleet_ui_service_pb';
import fixture from '../../../contracts/fleet-report-v1/fixtures/healthy.json';
import { App } from './App.tsx';
import { client } from './api.ts';
import { daySummary, INVENTORY, JOB_RUNS, NODE } from './test/nodes.ts';

const REPORT = { ...fixture, workload_inventory: INVENTORY };
const STATUS = {
  name: 'fleetStatus',
  generate_time: '2026-10-03T00:06:00Z',
  receive_time: '2026-10-03T00:05:02Z',
  freshness: 'fresh',
  changes: [],
  build_sha: '1'.repeat(40),
  report: REPORT,
};

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-10-03T00:06:00Z'), shouldAdvanceTime: true });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  window.location.hash = '';
});

function mock({ status = STATUS, nodes = [NODE], runs = JOB_RUNS }: Record<string, unknown> = {}) {
  vi.spyOn(client, 'getFleetStatus').mockResolvedValue(fromWire(FleetStatusSchema, status).message);
  vi.spyOn(client, 'listNodes').mockResolvedValue(fromWire(ListNodesResponseSchema, { nodes }).message);
  const summarize = vi
    .spyOn(client, 'summarizeNodeMetrics')
    .mockResolvedValue(fromWire(SummarizeNodeMetricsResponseSchema, daySummary()).message);
  const list = vi
    .spyOn(client, 'listJobRuns')
    .mockResolvedValue(fromWire(ListJobRunsResponseSchema, { job_runs: runs }).message);
  return { summarize, list };
}

function show(): ReturnType<typeof userEvent.setup> {
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={query}>
      <App />
    </QueryClientProvider>,
  );
  return userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
}

const figure = (name: string): HTMLElement => screen.getByRole('region', { name });

describe('the server page', () => {
  it('says nothing ran yet instead of drawing an empty page', async () => {
    const { report: _report, receive_time: _time, ...silent } = STATUS;
    mock({ status: { ...silent, freshness: 'never_seen' }, nodes: [] });
    show();
    expect(await screen.findByRole('heading', { name: '服务器还没有上报过' })).toBeVisible();
    expect(screen.queryByRole('list', { name: '服务器各部分' })).toBeNull();
  });
  it('puts the facts, the strip, the load, the memory and four figures on the first screen', async () => {
    mock();
    show();
    const strip = await screen.findByRole('list', { name: '服务器各部分' });
    expect(within(strip).getAllByRole('button')).toHaveLength(6);
    expect(within(strip).getByRole('button', { name: /k3s/ })).toHaveTextContent('3 个服务都在跑');
    expect(screen.getByText('配置').lastElementChild).toHaveTextContent('4 核 16.0 GB');
    expect(figure('最近 24 小时')).toBeVisible();
    expect(figure('内存用在哪')).toHaveTextContent('Newsletter 引擎');
    expect(figure('CPU')).toHaveTextContent('13%');
    expect(figure('内存')).toHaveTextContent('6.00 / 16.0 GB');
    expect(figure('磁盘')).toHaveTextContent('45.0 / 500 GB');
    expect(figure('网络')).toHaveTextContent('现在每秒收 1.50 MB');
    // The page starts at the facts: no heading of its own.
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
  });
  it('shows an old report as history: every step unknown, and a line that says so', async () => {
    mock({ status: { ...STATUS, freshness: 'missing', receive_time: '2026-10-02T20:00:00Z' } });
    show();
    expect(await screen.findByText(/不代表现在/)).toBeVisible();
    const marks = within(screen.getByRole('list', { name: '服务器各部分' })).getAllByRole('img');
    expect(new Set(marks.map((mark) => mark.dataset['state']))).toEqual(new Set(['unknown']));
  });
  it("falls back to an older observer's two percentages", async () => {
    mock({ nodes: [] });
    show();
    await screen.findByRole('list', { name: '服务器各部分' });
    expect(figure('内存')).toHaveTextContent('30.0%');
    expect(figure('磁盘')).toHaveTextContent('较满的一个，只有百分比');
    expect(figure('CPU')).toHaveTextContent('未知');
  });
  it('asks for seven days of load and runs when that is chosen', async () => {
    const { summarize, list } = mock();
    const user = show();
    await user.click(await screen.findByRole('button', { name: '7 天' }));
    expect(await screen.findByRole('region', { name: '最近 7 天' })).toBeVisible();
    await waitFor(() => expect(summarize).toHaveBeenCalledWith(expect.objectContaining({ range: Range.WEEK })));
    const last = list.mock.lastCall?.[0];
    expect(Number(last?.startTime?.seconds) * 1000).toBe(Date.parse('2026-09-26T00:05:00Z'));
  });
  it('opens a step, then a job inside the same window, and closes back to the page', async () => {
    mock();
    const user = show();
    const strip = await screen.findByRole('list', { name: '服务器各部分' });
    await user.click(within(strip).getByRole('button', { name: /数据备份/ }));
    const dialog = await screen.findByRole('dialog', { name: '备份和恢复演练' });
    const list = within(dialog).getByRole('list', { name: '上次跑得怎么样' });
    await user.click(within(list).getByRole('button', { name: 'Newsletter 引擎 · 备份' }));
    expect(await screen.findByRole('dialog', { name: 'Newsletter 引擎 · 备份' })).toBeVisible();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(window.location.hash).toBe('#/job/newsletter-backup');
    await user.click(screen.getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/');
  });
  it('keeps the page when the metrics cannot be read, and says which part is missing', async () => {
    mock();
    vi.spyOn(client, 'summarizeNodeMetrics').mockRejectedValue(new Error('denied'));
    show();
    expect(await screen.findByText(/负载曲线暂时读不到/)).toBeVisible();
    expect(figure('CPU')).toHaveTextContent('13%');
  });
  it('goes from the apps on the map to their windows', async () => {
    mock();
    const user = show();
    const map = await screen.findByRole('region', { name: '服务器里面现在怎么转' });
    await user.click(within(map).getByRole('button', { name: /^Newsletter 引擎/ }));
    expect(await screen.findByRole('dialog', { name: 'Newsletter 引擎' })).toBeVisible();
  });
  it('opens the longer history on its own page', async () => {
    mock();
    window.location.hash = '#/resources';
    show();
    expect(await screen.findByRole('region', { name: '各应用的内存' })).toBeVisible();
    expect(screen.queryByRole('list', { name: '服务器各部分' })).toBeNull();
  });
});
