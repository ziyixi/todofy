import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Newsletter, NewsletterConfigSync } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import type { NodeStatus } from '@ziyixi/proto/platform/runtime/v1/runtime_wire';
import fixture from '../../../../contracts/fleet-report-v1/fixtures/healthy.json';
import { ACTIONS_RECONCILE_URL, REBUILD_DOC_URL } from '../deployment.ts';
import { NewsletterConfigView } from './NewsletterConfigView.tsx';
import { NewsletterView } from './NewsletterView.tsx';
import { RuntimeView } from './RuntimeView.tsx';

const NOW = Date.parse('2026-10-03T00:00:00Z');
afterEach(cleanup);
/** One row of the lists, by the name in front of it. */
const row = (name: string): HTMLElement => {
  const item = screen.getByText(name).closest('li');
  if (item === null) throw new Error(`no row ${name}`);
  return item;
};
const stateOf = (name: string): string | undefined => within(row(name)).getByRole('img').dataset['state'];

describe('versions on the server', () => {
  const runtime = fixture.runtime as unknown as NodeStatus;
  it('names both versions only when they differ', () => {
    const view = render(<RuntimeView runtime={runtime} />);
    expect(row('Newsletter 引擎')).toHaveTextContent('版本 1111111');
    const other = structuredClone(fixture.runtime);
    const [workload] = other.workloads;
    if (!workload) throw new Error('missing fixture workload');
    workload.release.actual.source_sha = '2'.repeat(40);
    view.rerender(<RuntimeView runtime={other as unknown as NodeStatus} />);
    expect(row('Newsletter 引擎')).toHaveTextContent('要 1111111，在跑 2222222');
  });
  it('links a check to Actions and keeps the way back when the server cannot be reached', () => {
    render(<RuntimeView runtime={runtime} />);
    expect(screen.getByRole('link', { name: '在 GitHub 上检查或修复' })).toHaveAttribute('href', ACTIONS_RECONCILE_URL);
    expect(screen.getByRole('link', { name: /连不上时怎么恢复/ })).toHaveAttribute('href', REBUILD_DOC_URL);
  });
  it('does not call a missing answer a good one', () => {
    render(<RuntimeView runtime={null} />);
    expect(screen.getByText(/不能确认/)).toBeVisible();
  });
});

describe('the Newsletter engine', () => {
  const engine = fixture.newsletter as unknown as Newsletter;
  it.each([
    ['active', '可接收'],
    ['draining', '排空中'],
    ['frozen', '已冻结'],
    ['unknown', '未知'],
  ] as const)('describes intake independently of running work (%s)', (drain_state, expected) => {
    render(<NewsletterView newsletter={{ ...engine, inflight_count: 0, drain_state }} now={NOW} />);
    expect(row('接收新任务')).toHaveTextContent(expected);
    expect(row('接收新任务')).not.toHaveTextContent('运行中');
  });
  it('keeps an unread count unknown, never zero, and an unread process never healthy', () => {
    render(<NewsletterView newsletter={{ state: 'unavailable', drain_state: 'unknown' }} now={NOW} />);
    expect(stateOf('后台进程')).toBe('unknown');
    expect(row('没有确认完成的记录')).toHaveTextContent('未知');
    expect(row('最近一次投递')).toHaveTextContent('还没有记录');
  });
  it('names the kinds that are not settled and leaves the runs to the console', () => {
    const newsletter = {
      ...engine,
      unknown_count: 3,
      unknown_by_kind: { interrupted_activities: 2, workflow_attempts: 0, delivery: 1 },
      latest_delivery_state: 'provider_accepted',
      latest_delivery_time: '2026-10-02T23:30:00Z',
    } as unknown as Newsletter;
    render(<NewsletterView newsletter={newsletter} now={NOW} />);
    expect(stateOf('后台进程')).toBe('ok');
    expect(row('其中 运行中断')).toHaveTextContent('2');
    expect(screen.queryByText('其中 工作流步骤')).toBeNull();
    expect(row('最近一次投递')).toHaveTextContent('邮件服务已接收');
    const link = screen.getByRole('link', { name: /运行、期刊与备份详情/ });
    expect(link).toHaveAttribute('href', import.meta.env.VITE_NEWSLETTER_URL);
  });
  it.each([
    [{}, 'ok'],
    [{ active_digest: 'b'.repeat(64) }, 'unknown'],
    [{ error: 'CONFIG_ACTIVATION_FAILED' }, 'warn'],
    [{ last_attempt_time: '2026-10-02T23:00:00Z' }, 'warn'],
  ] as const)('judges the configuration by its own record: %j', (change, state) => {
    const config: NewsletterConfigSync = {
      active_revision: '1'.repeat(40),
      active_digest: 'a'.repeat(64),
      wanted_revision: '1'.repeat(40),
      wanted_digest: 'a'.repeat(64),
      wanted_commit: '2'.repeat(40),
      last_attempt_time: '2026-10-02T23:55:00Z',
      last_success_time: '2026-10-02T23:55:00Z',
      ...change,
    };
    render(<NewsletterConfigView config={config} now={NOW} />);
    expect(stateOf('内容配置')).toBe(state);
    if (config.error) expect(row('错误码')).toHaveTextContent(config.error);
  });
});
