/**
 * Synthetic GetReleasesView answers (dashboard.ui.v1 ReleasesView) for the UI tests: a ledger written while CI still
 * deployed (releasesView: one unit stuck, one converging, the rest in sync, drifted infrastructure and one drifted
 * switch), and the same once Deploy releases toward the desired state (desiredView, ui_check.json's answer). Made-up
 * repository, commits and runs.
 */
import type { ReleasesView, UnitRelease } from '@ziyixi/proto/dashboard/ui/v1/releases_view_wire';

export const sha = (n: number): string => n.toString(16).padEnd(40, '0');
export const MAIN = sha(0x8e438df);
const OLD = sha(0x2c71a09);

const unit = (name: string, overrides: Partial<UnitRelease> = {}): UnitRelease => ({
  unit: name,
  kind: 'worker',
  state: 'in_sync',
  since: null,
  source: MAIN,
  verified_at: '2026-09-29T15:40:00Z',
  run_id: '4100',
  deploy_job: 'success',
  unverified: null,
  ...overrides,
});

export function releasesView(overrides: Partial<ReleasesView> = {}): ReleasesView {
  return {
    name: 'releasesView',
    ledger: {
      status: 'ok',
      checked_at: '2026-09-29T16:46:00Z',
      repository_url: 'https://github.com/example-owner/example-repo',
    },
    ci: {
      source: MAIN,
      conclusion: 'success',
      finished_at: '2026-09-29T15:31:00Z',
      run_id: '4100',
      selected: 3,
      released: 2,
    },
    ci_pending: null,
    units: [
      unit('watch', {
        state: 'stuck',
        since: '2026-09-29T15:31:00Z',
        source: OLD,
        verified_at: '2026-09-28T21:02:00Z',
        run_id: '3900',
        deploy_job: 'failure',
      }),
      unit('platform', {
        kind: 'vps',
        state: 'converging',
        since: '2026-09-29T15:20:00Z',
        source: OLD,
        verified_at: '2026-09-28T20:00:00Z',
        run_id: '3800',
        deploy_job: null,
        unverified: { source: MAIN, state: 'in_progress', created_at: '2026-09-29T15:20:00Z' },
      }),
      unit('mail-hero'),
      unit('private', { kind: 'private', deploy_job: null, run_id: null, verified_at: '2026-09-29T15:07:00Z' }),
      unit('tasks', { deploy_job: 'skipped', source: OLD, verified_at: '2026-09-28T09:00:00Z', run_id: '3700' }),
    ],
    infra: {
      state: 'drift',
      reconcile: {
        source: MAIN,
        conclusion: 'failure',
        finished_at: '2026-09-29T16:04:00Z',
        run_id: '4300',
      },
      infra_apply: { source: OLD, conclusion: 'success', finished_at: '2026-09-28T04:56:00Z', run_id: '3600' },
      infra_auto_apply: null,
    },
    switches: [
      { name: 'TODOFY_PROCESSING_PAUSED', drift: true, value: 'true', expected: 'false', digest_only: false },
      { name: 'PLATFORM_OPS_PUBLIC_KEYS', drift: false, value: null, expected: null, digest_only: true },
      { name: 'VPS_DEPLOY_ENABLED', drift: false, value: 'true', expected: null, digest_only: false },
    ],
    ...overrides,
  };
}

/** The ledger once Deploy releases toward the desired state: CI deploys nothing, one unit due, one failed receipt. */
export function desiredView(overrides: Partial<ReleasesView> = {}): ReleasesView {
  const base = releasesView();
  return {
    ...base,
    ci: base.ci === null ? null : { ...base.ci, selected: 0, released: 0 },
    desired: { controller: true, source: MAIN, run_id: '4100', converged: 2, units: 5 },
    units: [
      unit('watch', {
        state: 'stuck',
        since: '2026-09-29T15:35:00Z',
        source: OLD,
        verified_at: '2026-09-28T21:02:00Z',
        run_id: '3900',
        deploy_job: null,
        unverified: { source: MAIN, state: 'failed', created_at: '2026-09-29T15:35:00Z' },
        desired: MAIN,
      }),
      unit('platform', {
        kind: 'vps',
        state: 'converging',
        since: '2026-09-29T15:20:00Z',
        source: OLD,
        verified_at: '2026-09-28T20:00:00Z',
        run_id: '3800',
        deploy_job: null,
        unverified: { source: MAIN, state: 'in_progress', created_at: '2026-09-29T15:20:00Z' },
        desired: MAIN,
      }),
      unit('links', {
        state: 'converging',
        source: OLD,
        verified_at: '2026-09-28T21:02:00Z',
        run_id: '3900',
        deploy_job: null,
        desired: MAIN,
      }),
      unit('mail-hero', { deploy_job: null, desired: MAIN }),
      unit('private', {
        kind: 'private',
        deploy_job: null,
        run_id: null,
        verified_at: '2026-09-29T15:07:00Z',
      }),
      unit('tasks', {
        deploy_job: null,
        source: OLD,
        verified_at: '2026-09-28T09:00:00Z',
        run_id: '3700',
        desired: OLD,
      }),
    ],
    ...overrides,
  };
}
