import { describe, expect, it } from 'vitest';
import fixture from '../../../contracts/fleet-report-v1/fixtures/host_converge.json';
import { statusSnapshot } from '../src/health.ts';
import { parseReport, reportCodes } from '../src/report.ts';

const NOW = Date.parse('2026-10-03T00:00:00Z');
const read = (value: unknown = fixture) => parseReport(JSON.stringify(value), 'vps', '1', NOW);
const snapshot = (value: unknown = fixture) =>
  statusSnapshot('fleet', read(value), NOW, NOW, { publicHost: 'fleet.example.test' });

describe('host converge reporting', () => {
  it('accepts a converged armed host with zero alerts and emits counters', () => {
    const report = read();
    expect(reportCodes(report)).toEqual([]);
    const status = snapshot();
    expect(status.health).toBe('ok');
    expect(status.signals).toEqual([]);
    expect(status.counters.host_converge_armed).toBe(1);
    expect(status.counters.host_converge_sequence).toBe(42);
    expect(status.counters.host_converge_retry_streak).toBeUndefined();
  });

  it('keeps an unarmed host quiet until armed or refused', () => {
    const status = snapshot({ ...fixture, host_converge: { armed: false } });
    expect(status.health).toBe('ok');
    expect(status.signals).toEqual([]);
    expect(status.counters.host_converge_armed).toBe(0);
  });

  it('raises critical host_converge_locked on lockouts and host config errors', () => {
    for (const agent of [
      { ...fixture.host_converge.agent, state: 'refused', code: 'HOST_REVIEW_REQUIRED', lockout: 'STAGE_MISSING' },
      { ...fixture.host_converge.agent, state: 'failed', code: 'CONVERGE_ROLLBACK_INCOMPLETE' },
      { ...fixture.host_converge.agent, state: 'failed', code: 'HOST_LOCK_INVALID' },
    ]) {
      const status = snapshot({ ...fixture, host_converge: { armed: true, agent } });
      expect(status.health).toBe('degraded');
      expect(status.signals).toContainEqual({ code: 'host_converge_locked', severity: 'critical', metrics: {} });
    }
  });

  it('raises warning host_converge_failed on rollbacks and terminal refusals', () => {
    for (const agent of [
      { ...fixture.host_converge.agent, state: 'rolled_back', code: 'ROLLED_BACK_HEALTH', detail: 'CONVERGE_HEALTH' },
      { ...fixture.host_converge.agent, state: 'refused', code: 'TARGET_EXHAUSTED' },
      { ...fixture.host_converge.agent, state: 'refused', code: 'REQUEST_INVALID' },
    ]) {
      const status = snapshot({ ...fixture, host_converge: { armed: true, agent } });
      expect(status.health).toBe('degraded');
      expect(status.signals).toContainEqual({ code: 'host_converge_failed', severity: 'warning', metrics: {} });
    }
  });

  it('raises warning host_converge_blocked only at retry_streak >= 3 for retryable codes', () => {
    const below = snapshot({
      ...fixture,
      host_converge: {
        armed: true,
        agent: { ...fixture.host_converge.agent, state: 'refused', code: 'HOST_BUSY', retry_streak: 2 },
      },
    });
    expect(below.signals).toEqual([]);
    expect(below.counters.host_converge_retry_streak).toBe(2);

    const blocked = snapshot({
      ...fixture,
      host_converge: {
        armed: true,
        agent: { ...fixture.host_converge.agent, state: 'refused', code: 'HOST_BUSY', retry_streak: 3 },
      },
    });
    expect(blocked.health).toBe('degraded');
    expect(blocked.signals).toContainEqual({
      code: 'host_converge_blocked',
      severity: 'warning',
      metrics: { retry_streak: 3 },
    });
  });

  it('reports intermediate agent states as info without degrading health', () => {
    const status = snapshot({
      ...fixture,
      host_converge: {
        armed: true,
        agent: { state: 'converging', retry_streak: 0, update_time: '2026-10-03T00:00:00Z' },
      },
    });
    expect(status.health).toBe('ok');
    expect(status.signals).toContainEqual({ code: 'host_converge_in_progress', severity: 'info', metrics: {} });
  });

  it('warns host_arm_refused only when no newer successful arm supersedes it', () => {
    const refusal = {
      code: 'ARM_BASELINE_UNKNOWN',
      sequence: 42,
      source_sha: '1'.repeat(40),
      refused: [{ category: 'slot_unit', sha256: 'a'.repeat(64) }],
      update_time: '2026-10-02T23:56:00Z',
    };
    const active = snapshot({
      ...fixture,
      host_converge: { ...fixture.host_converge, arm_refusal: refusal },
    });
    expect(active.signals).toContainEqual({ code: 'host_arm_refused', severity: 'warning', metrics: {} });

    const superseded = snapshot({
      ...fixture,
      host_converge: {
        ...fixture.host_converge,
        arm_refusal: { ...refusal, update_time: '2026-10-02T23:50:00Z' },
      },
    });
    expect(superseded.signals).toEqual([]);
  });
});
