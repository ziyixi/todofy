import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkloadInventory } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import { WorkloadInventoryView } from './WorkloadInventoryView.tsx';

const INVENTORY: WorkloadInventory = {
  state: 'observed',
  workloads: [
    {
      workload_key: 'sample-api',
      state: 'ready',
      desired_count: 2,
      ready_count: 2,
      restart_count: 0,
      readiness_probe: true,
    },
    { workload_key: 'sample-worker', state: 'starting', readiness_probe: false },
  ],
};

afterEach(cleanup);

describe('discovered workload readiness', () => {
  it('shows dynamic aliases, counts and probe declarations', () => {
    render(<WorkloadInventoryView inventory={INVENTORY} />);
    const api = screen.getByRole('rowheader', { name: 'sample-api' }).closest('tr') as HTMLElement;
    expect(within(api).getByText('就绪')).toBeVisible();
    expect(within(api).getByText('常驻服务')).toBeVisible();
    expect(within(api).getByText('就绪 2 / 2')).toBeVisible();
    expect(within(api).getByText('重启 0 次')).toBeVisible();
    expect(within(api).getByText('已声明就绪探针')).toBeVisible();
    const worker = screen.getByRole('rowheader', { name: 'sample-worker' }).closest('tr') as HTMLElement;
    expect(within(worker).getByText('启动中')).toBeVisible();
    expect(within(worker).getByText('就绪 ? / ?')).toBeVisible();
    expect(within(worker).getByText('重启次数未知')).toBeVisible();
    expect(within(worker).getByText('未声明就绪探针')).toBeVisible();
  });
  it('groups rows under the app their label names, private apps by id and unlabelled rows last', () => {
    render(
      <WorkloadInventoryView
        inventory={{
          state: 'observed',
          workloads: [
            { workload_key: 'loose-sync', state: 'ready', readiness_probe: false },
            { workload_key: 'newsletter', state: 'ready', readiness_probe: true, app: 'newsletter' },
            { workload_key: 'sample-api', state: 'ready', readiness_probe: true, app: 'sample' },
          ],
        }}
      />,
    );
    const groups = screen.getAllByRole('rowheader').filter((cell) => cell.getAttribute('scope') === 'rowgroup');
    expect(groups.map((cell) => cell.textContent)).toEqual(['Newsletter 引擎', 'sample', '未归属应用']);
  });
  it('shows a scheduled job by its last run, not by replica readiness', () => {
    render(
      <WorkloadInventoryView
        inventory={{
          state: 'observed',
          jobs: [
            {
              workload_key: 'sample-backup',
              state: 'degraded',
              readiness_probe: false,
              app: 'sample',
              suspended: false,
              last_schedule_time: '2026-10-02T11:20:00Z',
              last_success_time: '2026-10-01T11:23:41Z',
              active_count: 0,
              last_failure: 'oom_killed',
              last_exit_code: 137,
            },
            {
              workload_key: 'sample-restore',
              state: 'stopped',
              readiness_probe: false,
              app: 'sample',
              suspended: true,
              active_count: 0,
            },
            {
              workload_key: 'sample-sync',
              state: 'starting',
              readiness_probe: false,
              app: 'sample',
              active_count: 1,
              last_failure: 'deadline_exceeded',
            },
          ],
        }}
      />,
    );
    const failed = screen.getByRole('rowheader', { name: 'sample-backup' }).closest('tr') as HTMLElement;
    expect(within(failed).getByText('定时任务')).toBeVisible();
    expect(within(failed).getByText('上次运行失败')).toBeVisible();
    expect(within(failed).getByText(/^上次运行 \S/)).toBeVisible();
    expect(within(failed).queryByText(/就绪探针|就绪 \?/)).toBeNull();
    // Why the last failed run ended, from its failed Pod; a job that did not fail shows none.
    expect(within(failed).getByText('失败原因 超出内存上限被终止（退出码 137）')).toBeVisible();
    const paused = screen.getByRole('rowheader', { name: 'sample-restore' }).closest('tr') as HTMLElement;
    expect(within(paused).getByText('已暂停')).toBeVisible();
    expect(within(paused).getByText('上次运行 从未')).toBeVisible();
    expect(within(paused).getByText('上次成功 从未')).toBeVisible();
    expect(within(paused).queryByText(/失败原因/)).toBeNull();
    const running = screen.getByRole('rowheader', { name: 'sample-sync' }).closest('tr') as HTMLElement;
    expect(within(running).getByText('运行中 1 个')).toBeVisible();
    expect(within(running).getByText('失败原因 超过运行时限')).toBeVisible();
  });
  it.each([undefined, null])('keeps legacy reports without an inventory unknown (%s)', (inventory) => {
    render(<WorkloadInventoryView inventory={inventory} />);
    expect(screen.getByText('未知：此报告未提供工作负载就绪观测。')).toBeVisible();
    expect(screen.queryByRole('table')).toBeNull();
  });
  it('keeps unavailable discovery unknown', () => {
    render(<WorkloadInventoryView inventory={{ state: 'unavailable', workloads: [] }} />);
    expect(screen.getByText('未知：本次未能读取工作负载清单。')).toBeVisible();
    expect(screen.queryByText(/未发现声明监控/)).toBeNull();
  });
  it('shows bounded rows while stating a truncated inventory is incomplete', () => {
    render(<WorkloadInventoryView inventory={{ ...INVENTORY, state: 'truncated' }} />);
    expect(screen.getByText(/清单不完整.*其余工作负载状态未知/)).toBeVisible();
    expect(screen.getByRole('rowheader', { name: 'sample-api' })).toBeVisible();
  });
  it('distinguishes a successful empty discovery from missing evidence', () => {
    render(<WorkloadInventoryView inventory={{ state: 'observed' }} />);
    expect(screen.getByText('本次未发现声明监控的工作负载。')).toBeVisible();
  });
});
