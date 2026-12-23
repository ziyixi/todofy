import { expect, it } from 'vitest';
import { appStatus, type AppFacts } from '../src/ops-status.ts';

const NOW = Date.parse('2026-12-23T12:00:00Z');

const healthy: AppFacts = {
  access: true,
  host: 'flows.ziyixi.science',
  flows: 3,
  activeRuns: 0,
  failedRuns: 0,
  stuckFlows: 0,
  restoring: false,
  unrestored: null,
  backup: null,
  verify: null,
  copy: null,
};

it('reports clean health with counters when everything is healthy', () => {
  const status = appStatus(healthy, NOW);
  expect(status.health).toBe('ok');
  expect(status.signals).toEqual([]);
  expect(status.counters).toMatchObject({ flows: 3, active_runs: 0, failed_runs: 0, stuck_flows: 0 });
});

it('reports access_not_configured, run_failed, start_stuck and maintenance_mode', () => {
  const status = appStatus({ ...healthy, access: false, failedRuns: 2, stuckFlows: 1, restoring: true }, NOW);
  const codes = status.signals.map(({ code }) => code);
  expect(codes).toContain('access_not_configured');
  expect(codes).toContain('run_failed');
  expect(codes).toContain('start_stuck');
  expect(status.modes).toMatchObject({ maintenance: true });
});
