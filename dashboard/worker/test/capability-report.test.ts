/** A declared capability's evidence (src/capability-report.ts): the clocks, the four deadlines, the conditions. */
import { describe, expect, it } from 'vitest';
import type { OpsStatus } from '../src/api-types.ts';
import {
  CAPABILITY_DEADLINE_HOURS,
  CAPABILITY_REPORTS,
  capabilityConditions,
  nextWatch,
  storedWatch,
  type CapabilityReport,
  type KeptStatus,
} from '../src/capability-report.ts';

const HOUR = 3_600_000;
const MAX_AGE = HOUR;
const T0 = Date.parse('2026-12-10T00:00:00Z');

const REPORTS: readonly CapabilityReport[] = [
  { source: 'demo', capability: 'backup', from: 'demo', counter: null },
  { source: 'demo', capability: 'second_copy', from: 'demo', counter: 'second_copy_at_ms' },
  { source: 'demo', capability: 'restore_drill', from: 'storage', counter: 'drill_demo_age_hours' },
  { source: 'vps-demo', capability: 'backup', from: 'storage', counter: 'vps_backup_age_hours' },
];

function status(counters: Record<string, number>, lastBackupAt: string | null = null): OpsStatus {
  return {
    version: 1,
    app: 'demo',
    generated_at: '2026-12-10T00:00:00Z',
    health: 'ok',
    modes: { maintenance: false },
    guard: { level: 'normal', reason: null, until: null, set_at: null, deferred: false },
    signals: [],
    counters,
    last_backup_at: lastBackupAt,
    ui_url: null,
    capabilities: [],
  } as unknown as OpsStatus;
}

const kept = (value: OpsStatus, at: number): KeptStatus => ({ status: value, status_at: at });

/** Nothing reported by either status, both read at `at`. */
const silent = (at: number): Record<string, KeptStatus> => ({
  demo: kept(status({}), at),
  storage: kept(status({}), at),
});

describe('CAPABILITY_REPORTS', () => {
  it('is generated for every declared capability with evidence, once each', () => {
    const keys = CAPABILITY_REPORTS.map((report) => `${report.source}:${report.capability}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(CAPABILITY_REPORTS).toContainEqual({
      source: 'tasks',
      capability: 'second_copy',
      from: 'tasks',
      counter: 'second_copy_at_ms',
    });
    expect(CAPABILITY_REPORTS).toContainEqual({
      source: 'newsletter',
      capability: 'backup',
      from: 'storage',
      counter: 'vps_backup_age_hours',
    });
    expect(CAPABILITY_REPORTS).toContainEqual({
      source: 'dashboard',
      capability: 'restore_drill',
      from: 'storage',
      counter: 'drill_home_age_hours',
    });
    // Home's own backup and second copy are its own conditions, not a report.
    expect(
      CAPABILITY_REPORTS.filter((report) => report.source === 'dashboard').map((report) => report.capability),
    ).toEqual(['restore_drill']);
  });
});

describe('storedWatch', () => {
  it('keeps finite times only', () => {
    expect(storedWatch(null)).toEqual({});
    expect(storedWatch([1])).toEqual({});
    expect(storedWatch({ 'demo:backup': T0, 'demo:second_copy': 'x', 'demo:restore_drill': -1, x: 1.5 })).toEqual({
      'demo:backup': T0,
    });
  });
});

describe('nextWatch', () => {
  it('starts a clock when a fresh status first lacks the evidence and keeps its start', () => {
    const first = nextWatch({}, silent(T0), T0, MAX_AGE, REPORTS);
    expect(first).toEqual({
      'demo:backup': T0,
      'demo:second_copy': T0,
      'demo:restore_drill': T0,
      'vps-demo:backup': T0,
    });
    expect(nextWatch(first, silent(T0 + 5 * HOUR), T0 + 5 * HOUR, MAX_AGE, REPORTS)).toEqual(first);
  });

  it('stops the clock once the evidence is reported', () => {
    const watch = { 'demo:backup': T0, 'demo:second_copy': T0, 'demo:restore_drill': T0, 'vps-demo:backup': T0 };
    const now = T0 + 2 * HOUR;
    const statuses = {
      demo: kept(status({ second_copy_at_ms: T0 }, '2026-12-10T01:00:00Z'), now),
      storage: kept(status({ drill_demo_age_hours: 0, vps_backup_age_hours: 0 }), now),
    };
    expect(nextWatch(watch, statuses, now, MAX_AGE, REPORTS)).toEqual({});
  });

  it('neither starts nor stops a clock without a fresh status', () => {
    const stale = {
      demo: kept(status({ second_copy_at_ms: T0 }), T0 - 2 * HOUR),
      storage: { status: null, status_at: null },
    };
    expect(nextWatch({}, stale, T0, MAX_AGE, REPORTS)).toEqual({});
    expect(nextWatch({ 'demo:second_copy': T0 - HOUR }, stale, T0, MAX_AGE, REPORTS)).toEqual({
      'demo:second_copy': T0 - HOUR,
    });
    expect(nextWatch({}, {}, T0, MAX_AGE, REPORTS)).toEqual({});
  });

  it('drops the clocks of capabilities no longer declared', () => {
    expect(nextWatch({ 'gone:backup': T0 }, silent(T0), T0, MAX_AGE, [])).toEqual({});
  });
});

describe('capabilityConditions', () => {
  const watch = { 'demo:backup': T0, 'demo:second_copy': T0, 'demo:restore_drill': T0, 'vps-demo:backup': T0 };
  const at = (hours: number) =>
    capabilityConditions(watch, silent(T0 + hours * HOUR), T0 + hours * HOUR, MAX_AGE, REPORTS);

  it('stays quiet before a deadline, a release starting every clock afresh', () => {
    expect(
      capabilityConditions(nextWatch({}, silent(T0), T0, MAX_AGE, REPORTS), silent(T0), T0, MAX_AGE, REPORTS),
    ).toEqual([]);
    expect(at(25)).toEqual([]);
  });

  it('warns for a backup unreported for 26 hours', () => {
    expect(CAPABILITY_DEADLINE_HOURS.backup).toBe(26);
    expect(at(26)).toEqual([
      { source: 'demo', code: 'capability_unreported', severity: 'warning', metrics: { backup_unreported_hours: 26 } },
      {
        source: 'vps-demo',
        code: 'capability_unreported',
        severity: 'warning',
        metrics: { backup_unreported_hours: 26 },
      },
    ]);
  });

  it('adds a second copy unreported for 3 days', () => {
    expect(CAPABILITY_DEADLINE_HOURS.second_copy).toBe(72);
    expect(at(71)[0]?.metrics).toEqual({ backup_unreported_hours: 71 });
    expect(at(72)[0]?.metrics).toEqual({ backup_unreported_hours: 72, second_copy_unreported_hours: 72 });
  });

  it('adds a restore drill unreported for 35 days, in days', () => {
    expect(CAPABILITY_DEADLINE_HOURS.restore_drill).toBe(35 * 24);
    expect(at(35 * 24 - 1)[0]?.metrics).not.toHaveProperty('restore_drill_unreported_days');
    expect(at(35 * 24)[0]?.metrics).toEqual({
      backup_unreported_hours: 840,
      second_copy_unreported_hours: 840,
      restore_drill_unreported_days: 35,
    });
  });

  it('says nothing once the evidence is reported or without a fresh status', () => {
    const now = T0 + 40 * 24 * HOUR;
    const reported = {
      demo: kept(status({ second_copy_at_ms: T0 }, '2026-12-10T01:00:00Z'), now),
      storage: kept(status({ drill_demo_age_hours: 1, vps_backup_age_hours: 1 }), now),
    };
    expect(capabilityConditions(watch, reported, now, MAX_AGE, REPORTS)).toEqual([]);
    expect(capabilityConditions(watch, { demo: kept(status({}), now - 2 * HOUR) }, now, MAX_AGE, REPORTS)).toEqual([]);
  });
});
