import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromWire } from '@ziyixi/proto/wire-json';
import {
  FleetStatusSchema,
  ListNodesResponseSchema,
  SummarizeNodeMetricsResponseSchema,
} from '@ziyixi/proto/fleet/ui/v1/fleet_ui_service_pb';
import fixture from '../../../contracts/fleet-report-v1/fixtures/healthy.json';
import { App } from './App.tsx';
import { client } from './api.ts';
import { daySummary, NODE } from './test/nodes.ts';

const BASE = {
  name: 'fleetStatus',
  generate_time: '2026-10-03T00:00:00Z',
  freshness: 'never_seen',
  changes: [],
  build_sha: '1'.repeat(40),
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.location.hash = '';
});
function show(value: unknown, nodes: unknown[] = []): void {
  vi.spyOn(client, 'getFleetStatus').mockResolvedValue(fromWire(FleetStatusSchema, value).message);
  vi.spyOn(client, 'listNodes').mockResolvedValue(
    fromWire(ListNodesResponseSchema, nodes.length ? { nodes } : {}).message,
  );
  vi.spyOn(client, 'summarizeNodeMetrics').mockResolvedValue(
    fromWire(SummarizeNodeMetricsResponseSchema, daySummary()).message,
  );
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={query}>
      <App />
    </QueryClientProvider>,
  );
}

describe('Fleet owner page', () => {
  it('shows truthful never-seen state and no invented healthy service', async () => {
    show(BASE);
    expect(await screen.findByRole('heading', { name: '尚未接入' })).toBeVisible();
    expect(screen.getByRole('button', { name: '刷新状态' })).toBeVisible();
    expect(screen.queryByText('进程健康')).toBeNull();
  });
  it('shows discovered readiness before independent release evidence', async () => {
    const inventory = {
      state: 'observed',
      workloads: [
        {
          workload_key: 'sample-api',
          state: 'ready',
          desired_count: 1,
          ready_count: 1,
          restart_count: 0,
          readiness_probe: false,
        },
      ],
    };
    show({
      ...BASE,
      freshness: 'fresh',
      report: { ...fixture, workload_inventory: inventory, runtime: null },
      receive_time: '2026-10-03T00:00:00Z',
    });
    const heading = await screen.findByRole('heading', { name: '工作负载就绪' });
    const section = heading.closest('section') as HTMLElement;
    expect(within(section).getByRole('rowheader', { name: 'sample-api' })).toBeVisible();
    expect(within(section).getByText('未声明就绪探针')).toBeVisible();
    expect(section.nextElementSibling).toContainElement(screen.getByRole('heading', { name: '发布与运行时' }));
    expect(section.nextElementSibling).toHaveTextContent('运行时核验：未知');
  });
  it('marks old observations and shows desired and actual identities separately', async () => {
    const report = structuredClone(fixture);
    const workload = report.runtime.workloads[0];
    if (!workload) throw new Error('missing fixture workload');
    workload.release.actual.source_sha = '2'.repeat(40);
    show({ ...BASE, freshness: 'stale', report, receive_time: '2026-10-03T00:00:00Z' });
    expect(await screen.findByRole('heading', { name: '观测延迟' })).toBeVisible();
    expect(screen.getByText('以下是历史观测，不能代表当前服务健康。')).toBeVisible();
    expect(screen.getByText('2'.repeat(40))).toBeVisible();
    const commit = screen.getByText('提交').closest('.compare-row') as HTMLElement;
    expect(within(commit).getByText('目标').nextElementSibling).toHaveTextContent('1'.repeat(40));
    expect(within(commit).getByText('实际').nextElementSibling).toHaveTextContent('2'.repeat(40));
    expect(within(commit).getByText('不一致')).toBeVisible();
    const image = screen.getByText('镜像').closest('.compare-row') as HTMLElement;
    expect(within(image).queryByText('不一致')).toBeNull();
  });
  it('shows a held release independently of healthy workload observations', async () => {
    const report = {
      ...fixture,
      runtime: {
        ...fixture.runtime,
        current_release: {
          name: 'releases/6b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e',
          request_id: '6b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e',
          phase: 'held',
          etag: 'version-3',
          update_time: '2026-10-03T00:00:00Z',
          error_code: 'BUSINESS_OUTCOME_UNKNOWN',
        },
      },
    };
    show({ ...BASE, freshness: 'fresh', report, receive_time: '2026-10-03T00:00:00Z' });
    expect(await screen.findByRole('heading', { name: '当前发布操作' })).toBeVisible();
    expect(screen.getByText('BUSINESS_OUTCOME_UNKNOWN')).toBeVisible();
    expect(screen.getByText(/暂停待处理/)).toBeVisible();
  });
  it('explains the unknown aggregate independently of process health and links to configured Home', async () => {
    const report = structuredClone(fixture);
    report.newsletter.unknown_count = 32;
    show({ ...BASE, freshness: 'fresh', report, receive_time: '2026-10-03T00:00:00Z' });
    expect(await screen.findByRole('heading', { name: 'Newsletter' })).toBeVisible();
    expect(screen.getByText('未确认完成记录').nextElementSibling).toHaveTextContent('32');
    expect(screen.getByText(/后台进程：健康/)).toBeVisible();
    expect(screen.getByText(/合计并非失败邮件数/)).toBeVisible();
    expect(screen.queryByText(/关闭提醒/)).toBeNull();
    expect(screen.getByRole('link', { name: '返回个人控制台' })).toHaveAttribute('href', import.meta.env.VITE_HOME_URL);
    // Fleet counts; the Newsletter console reads the runs, issues and Notion backup behind those counts.
    expect(screen.getByRole('link', { name: '运行、期刊与备份详情 →' })).toHaveAttribute(
      'href',
      import.meta.env.VITE_NEWSLETTER_URL,
    );
    expect(import.meta.env.VITE_NEWSLETTER_URL).toMatch(/^https:\/\/[a-z0-9.-]+\/$/);
  });
  it('does not turn missing Newsletter observations into zero or a healthy process', async () => {
    const report = { ...fixture, newsletter: { state: 'unavailable', drain_state: 'unknown' } };
    show({ ...BASE, freshness: 'fresh', report, receive_time: '2026-10-03T00:00:00Z' });
    expect(await screen.findByRole('heading', { name: 'Newsletter' })).toBeVisible();
    expect(screen.getByText('未确认完成记录').nextElementSibling).toHaveTextContent('未知');
    expect(screen.getByText(/后台进程：未知/)).toBeVisible();
  });
  it.each([
    ['provider_accepted', '邮件服务已接收'],
    ['rejected', '邮件服务拒绝'],
    ['unknown', '结果尚未确认'],
  ])(
    'shows the latest %s outcome independently of a healthy process and historical records',
    async (state, outcome) => {
      const report = {
        ...fixture,
        newsletter: {
          ...fixture.newsletter,
          unknown_count: 4,
          unknown_revision: 7,
          unknown_by_kind: {
            interrupted_activities: 2,
            packets: 1,
            workflow_attempts: 0,
            notion_entities: 0,
            notion_versions: 0,
            delivery: 1,
          },
          latest_delivery_state: state,
          latest_delivery_time: '2026-10-02T23:30:00.000Z',
        },
      };
      show({ ...BASE, freshness: 'fresh', report, receive_time: '2026-10-03T00:00:00Z' });
      expect(await screen.findByRole('heading', { name: 'Newsletter' })).toBeVisible();
      expect(screen.getByText(/后台进程：健康/)).toBeVisible();
      expect(screen.getByText(new RegExp(`最近投递记录：${outcome}`)).querySelector('time')).toHaveAttribute(
        'datetime',
        '2026-10-02T23:30:00Z',
      );
      expect(screen.getByText('未确认完成记录').nextElementSibling).toHaveTextContent('4');
      expect(screen.getByText('运行中断').nextElementSibling).toHaveTextContent('2');
      expect(screen.getByText('邮件投递').nextElementSibling).toHaveTextContent('1');
      // Notion is Newsletter's backup copy, never a destination of its own.
      expect(screen.getByText('Notion 备份·创建').nextElementSibling).toHaveTextContent('0');
      expect(screen.getByText('Notion 备份·更新').nextElementSibling).toHaveTextContent('0');
      expect(screen.getByText(/需要核对/)).toBeVisible();
    },
  );
  it('keeps absent legacy delivery metadata visibly unobserved', async () => {
    show({ ...BASE, freshness: 'fresh', report: fixture, receive_time: '2026-10-03T00:00:00Z' });
    expect(await screen.findByText('最近投递记录：暂未取得')).toBeVisible();
    expect(screen.queryByText('运行中断')).toBeNull();
  });
  it('summarises each node from its latest sample', async () => {
    show({ ...BASE, freshness: 'fresh', report: fixture, receive_time: '2026-10-03T00:05:02Z' }, [NODE]);
    const node = await screen.findByRole('article', { name: '节点 vps' });
    const tile = (name: string): HTMLElement => within(node).getByText(name).parentElement as HTMLElement;
    expect(tile('CPU 使用率')).toHaveTextContent('12.5%');
    expect(tile('CPU 使用率')).toHaveTextContent('4 核 · I/O 等待 0.4%');
    expect(tile('内存')).toHaveTextContent('6.00 / 16.0 GiB');
    expect(tile('内存')).toHaveTextContent('37.5%');
    expect(tile('磁盘')).toHaveTextContent('k3s 数据9.0% · 45.0 / 500 GiB');
    expect(tile('网络')).toHaveTextContent('↓ 1.50 MiB/s');
    expect(tile('负载')).toHaveTextContent('0.42');
    expect(within(node).getByText(/运行时间：/)).toHaveTextContent('开机于');
  });
  it("keeps an older observer's report visibly unknown apart from its two percentages", async () => {
    show({ ...BASE, freshness: 'fresh', report: fixture, receive_time: '2026-10-03T00:00:00Z' });
    const node = await screen.findByRole('article', { name: '节点 vps' });
    const tile = (name: string): HTMLElement => within(node).getByText(name).parentElement as HTMLElement;
    expect(within(node).getByText('未上报指标')).toBeVisible();
    expect(tile('CPU 使用率')).toHaveTextContent('未知');
    expect(tile('内存')).toHaveTextContent('30.0%');
    expect(tile('磁盘')).toHaveTextContent('20.0%');
    expect(tile('网络')).toHaveTextContent('未知');
    expect(within(node).getByText(/运行时间：/)).toHaveTextContent('运行时间：未知');
  });
  it("keeps an older observer's percentages as current as the host report", async () => {
    show({ ...BASE, freshness: 'fresh', report: fixture, receive_time: '2026-10-03T00:00:00Z' });
    const node = await screen.findByRole('article', { name: '节点 vps' });
    expect(node).not.toHaveClass('dated');
    expect(screen.queryByText(/报告百分比/)).toBeNull();
  });
  it("waits for the node list before falling back to the report's percentages", async () => {
    vi.spyOn(client, 'getFleetStatus').mockResolvedValue(
      fromWire(FleetStatusSchema, {
        ...BASE,
        freshness: 'fresh',
        report: fixture,
        receive_time: '2026-10-03T00:00:00Z',
      }).message,
    );
    vi.spyOn(client, 'listNodes').mockReturnValue(new Promise(() => undefined));
    const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={query}>
        <App />
      </QueryClientProvider>,
    );
    expect(await screen.findByRole('heading', { name: '系统 daemon' })).toBeVisible();
    expect(screen.queryByText('未上报指标')).toBeNull();
  });
  it('says node metrics are unreadable rather than unreported when the node list fails', async () => {
    vi.spyOn(client, 'getFleetStatus').mockResolvedValue(
      fromWire(FleetStatusSchema, {
        ...BASE,
        freshness: 'fresh',
        report: fixture,
        receive_time: '2026-10-03T00:00:00Z',
      }).message,
    );
    vi.spyOn(client, 'listNodes').mockRejectedValue(new Error('denied'));
    const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={query}>
        <App />
      </QueryClientProvider>,
    );
    const node = await screen.findByRole('article', { name: '节点 vps' });
    expect(within(node).getByText('指标暂时无法读取')).toBeVisible();
    expect(within(node).queryByText('未上报指标')).toBeNull();
    expect(within(node).getByText('内存').parentElement).toHaveTextContent('30.0%');
  });
  it('states uptime only as far as a late sample proves it', async () => {
    show({ ...BASE, freshness: 'stale', report: fixture, receive_time: '2026-10-03T00:05:02Z' }, [
      { ...NODE, receive_time: '2026-10-02T00:05:02Z', sample_time: '2026-10-02T00:05:00Z' },
    ]);
    const node = await screen.findByRole('article', { name: '节点 vps' });
    expect(within(node).getByText(/运行时间：/)).toHaveTextContent('截至最近样本已运行 1 天');
  });
  it('opens resources in its own tab', async () => {
    const user = userEvent.setup();
    show({ ...BASE, freshness: 'fresh', report: fixture, receive_time: '2026-10-03T00:00:00Z' }, [NODE]);
    expect(await screen.findByRole('link', { name: '概览' })).toHaveAttribute('aria-current', 'page');
    await user.click(screen.getByRole('link', { name: '资源' }));
    expect(await screen.findByRole('button', { name: '24 小时' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('link', { name: '资源' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('heading', { name: 'Newsletter' })).toBeNull();
  });
  it('renders recent state change entries when view.changes is non-empty', async () => {
    show({
      ...BASE,
      freshness: 'fresh',
      report: fixture,
      receive_time: '2026-10-03T00:00:00Z',
      changes: [
        { observation_time: '2026-10-03T00:00:00Z', code: 'resolved_daemon_ssh_failed' },
        { observation_time: '2026-10-02T23:55:00Z', code: 'daemon_ssh_failed' },
        { observation_time: '2026-10-02T23:50:00Z', code: 'first_receipt' },
      ],
    });
    const heading = await screen.findByRole('heading', { name: '最近状态变化' });
    const section = heading.closest('section') as HTMLElement;
    const items = within(section).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent('resolved_daemon_ssh_failed');
    expect(items[0]?.querySelector('time')).toHaveAttribute('datetime', '2026-10-03T00:00:00Z');
    expect(items[1]).toHaveTextContent('daemon_ssh_failed');
    expect(items[2]).toHaveTextContent('first_receipt');
    expect(within(section).queryByText('暂无记录')).toBeNull();
  });
});
