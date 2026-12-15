import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { HostConvergeView } from './HostConvergeView.tsx';

describe('HostConvergeView', () => {
  it('renders component pin states and converged agent details', () => {
    render(
      <HostConvergeView
        components={[
          { component: 'k3s', state: 'current' },
          { component: 'cloudflared', state: 'outdated' },
        ]}
        converge={{
          armed: true,
          agent: {
            state: 'converged',
            code: 'CONVERGED',
            epoch: 1,
            sequence: 42,
            source_sha: '1'.repeat(40),
            retry_streak: 0,
            update_time: '2026-10-03T00:00:00Z',
          },
          arm: {
            mode: 'first',
            epoch: 1,
            sequence: 42,
            source_sha: '1'.repeat(40),
            floor_epoch: 1,
            floor_sequence: 42,
            update_time: '2026-10-02T23:55:00Z',
          },
        }}
      />,
    );
    expect(screen.getByText('k3s')).toBeInTheDocument();
    expect(screen.getByText('最新')).toBeInTheDocument();
    expect(screen.getByText('需更新')).toBeInTheDocument();
    expect(screen.getByText('已启用')).toBeInTheDocument();
    expect(screen.getByText('CONVERGED')).toBeInTheDocument();
    expect(screen.getByText(/下限 1\/42/)).toBeInTheDocument();
  });

  it('surfaces active arm refusals and lockout details', () => {
    render(
      <HostConvergeView
        components={undefined}
        converge={{
          armed: false,
          agent: {
            state: 'refused',
            code: 'HOST_REVIEW_REQUIRED',
            lockout: 'STAGE_MISSING',
            retry_streak: 0,
            update_time: '2026-10-03T00:00:00Z',
          },
          arm_refusal: {
            code: 'ARM_BASELINE_UNKNOWN',
            sequence: 42,
            source_sha: '2'.repeat(40),
            refused: [{ category: 'slot_unit', sha256: 'a'.repeat(64) }],
            update_time: '2026-10-03T00:00:00Z',
          },
        }}
      />,
    );
    expect(screen.getByText('未启用')).toBeInTheDocument();
    expect(screen.getByText('STAGE_MISSING')).toBeInTheDocument();
    expect(screen.getByText('ARM_BASELINE_UNKNOWN')).toBeInTheDocument();
    expect(screen.getByText(/slot_unit/)).toBeInTheDocument();
  });
});
