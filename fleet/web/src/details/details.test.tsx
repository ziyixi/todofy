import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  HostConvergeObservation,
  Newsletter,
  NewsletterConfigSync,
} from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import type { NodeStatus, ReconcilePlan } from '@ziyixi/proto/platform/runtime/v1/runtime_wire';
import fixture from '../../../../contracts/fleet-report-v1/fixtures/healthy.json';
import { ACTIONS_RECONCILE_URL, REBUILD_DOC_URL } from '../deployment.ts';
import { HostConvergeView } from './HostConvergeView.tsx';
import { NewsletterConfigView } from './NewsletterConfigView.tsx';
import { NewsletterView } from './NewsletterView.tsx';
import { ReconcileView } from './ReconcileView.tsx';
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
  it('shows a held release beside healthy workloads, with its reason', () => {
    const release = {
      name: 'releases/6b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e',
      request_id: '6b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e',
      phase: 'held',
      etag: 'version-3',
      update_time: '2026-10-03T00:00:00Z',
      error_code: 'BUSINESS_OUTCOME_UNKNOWN',
    };
    render(<RuntimeView runtime={{ ...runtime, current_release: release } as unknown as NodeStatus} />);
    expect(stateOf('这次发布')).toBe('warn');
    expect(row('停下的原因')).toHaveTextContent('BUSINESS_OUTCOME_UNKNOWN');
  });
  it('does not call a missing answer a good one', () => {
    render(<RuntimeView runtime={null} />);
    expect(screen.getByText(/不能确认/)).toBeVisible();
  });
});

describe('the configuration check', () => {
  const plan: ReconcilePlan = {
    name: 'reconcilePlan',
    state: 'clean',
    base_release: 'releases/6b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e',
    base_etag: 'version-1',
    fingerprint: 'a'.repeat(64),
    observed_at: '2026-10-03T00:00:00Z',
    changes: [],
  };
  it('says a clean check restarts nothing, and a missing one proves nothing', () => {
    const view = render(<ReconcileView plan={plan} />);
    expect(screen.getByText(/不会重启服务/)).toBeVisible();
    view.rerender(<ReconcileView plan={null} />);
    expect(screen.getByText(/不能确认和代码一致/)).toBeVisible();
  });
  it('links a repair to Actions and keeps the way back when the server cannot be reached', () => {
    const changes = [{ resource_key: 'newsletter', action: 'update' as const, reason_code: 'RUNTIME_FIELDS_CHANGED' }];
    render(<ReconcileView plan={{ ...plan, state: 'repairable', changes }} />);
    expect(screen.getByText(/恢复成当前已接受的版本/)).toBeVisible();
    expect(row('Newsletter 引擎')).toHaveTextContent('设置和已接受的版本不同');
    expect(screen.getByRole('link', { name: '在 GitHub 上检查或修复' })).toHaveAttribute('href', ACTIONS_RECONCILE_URL);
    expect(screen.getByRole('link', { name: /连不上时怎么恢复/ })).toHaveAttribute('href', REBUILD_DOC_URL);
  });
  it('keeps a paused engine paused', () => {
    render(<ReconcileView plan={{ ...plan, state: 'manual_required', reason_code: 'BUSINESS_PAUSED' }} />);
    expect(screen.getByText(/修复会保留暂停状态/)).toBeVisible();
    expect(screen.queryByText(/运行 repair/)).toBeNull();
  });
});

describe('the host programs', () => {
  const agent = { state: 'converged', code: 'CONVERGED', retry_streak: 0, update_time: '2026-10-03T00:00:00Z' };
  it('marks each program and the agent that updates them', () => {
    const converge = { armed: true, agent } as unknown as HostConvergeObservation;
    render(
      <HostConvergeView
        components={[
          { component: 'k3s', state: 'current' },
          { component: 'cloudflared', state: 'outdated' },
        ]}
        converge={converge}
      />,
    );
    expect(stateOf('k3s')).toBe('ok');
    expect(stateOf('主机隧道')).toBe('warn');
    expect(row('自动更新')).toHaveTextContent('已启用');
  });
  it('shows a lock and a refusal that is newer than the last enabling', () => {
    const converge = {
      armed: false,
      agent: { ...agent, state: 'refused', code: 'HOST_REVIEW_REQUIRED', lockout: 'STAGE_MISSING' },
      arm_refusal: {
        code: 'ARM_BASELINE_UNKNOWN',
        sequence: 42,
        source_sha: '2'.repeat(40),
        refused: [{ category: 'slot_unit', sha256: 'a'.repeat(64) }],
        update_time: '2026-10-03T00:00:00Z',
      },
    } as unknown as HostConvergeObservation;
    render(<HostConvergeView components={undefined} converge={converge} />);
    expect(stateOf('自动更新')).toBe('danger');
    expect(row('自动更新')).toHaveTextContent('STAGE_MISSING');
    expect(row('启用被拒绝')).toHaveTextContent('ARM_BASELINE_UNKNOWN');
    expect(row('启用被拒绝')).toHaveTextContent('slot_unit');
  });
});

describe('the Newsletter engine', () => {
  const engine = fixture.newsletter as unknown as Newsletter;
  it('keeps an unread count unknown, never zero, and an unread process never healthy', () => {
    render(<NewsletterView newsletter={{ state: 'unavailable', drain_state: 'unknown' } as Newsletter} now={NOW} />);
    expect(stateOf('后台进程')).toBe('unknown');
    expect(row('没有确认完成的记录')).toHaveTextContent('未知');
    expect(row('最近一次投递')).toHaveTextContent('还没有记录');
  });
  it('names the kinds that are not settled and leaves the runs to the console', () => {
    const newsletter = {
      ...engine,
      unknown_count: 3,
      unknown_by_kind: { interrupted_activities: 2, packets: 0, delivery: 1 },
      latest_delivery_state: 'provider_accepted',
      latest_delivery_time: '2026-10-02T23:30:00Z',
    } as unknown as Newsletter;
    render(<NewsletterView newsletter={newsletter} now={NOW} />);
    expect(stateOf('后台进程')).toBe('ok');
    expect(row('其中 运行中断')).toHaveTextContent('2');
    expect(screen.queryByText('其中 采编记录')).toBeNull();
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
