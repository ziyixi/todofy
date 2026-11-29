/**
 * The owner API's backup facts (src/backup-overview.ts): an app's backup as its last ops-v1 status reported it (its last
 * backup, its second copy's counters and warnings, its verification's counters and warning), nothing inferred when it
 * reports none or a counter is no instant; Home's own second copy and verification; and the overview over the real
 * registry, Home's own and every ops-v1 app's in the registry's order, as dashboard.ui.v1 BackupOverview says and
 * bounded by the registry. Synthetic values only.
 */
import { BackupOverviewSchema } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import { describe, expect, it } from 'vitest';
import { BACKUP_STALE_MS } from '../src/backup.ts';
import { appBackup, backupOverview, homeSecondCopy, homeVerification } from '../src/backup-overview.ts';
import type { VerifyResult } from '../src/backup-verify.ts';
import type { StatusDoc } from '../src/docs.ts';
import { REGISTRY } from '../src/registry.ts';
import { expectWire } from './wire-conformance.ts';

const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const HOUR = 3_600_000;

/** A stored status of `patch` (only what the backup facts read), read an hour ago. */
function doc(patch: Partial<OpsStatus>): StatusDoc {
  const status = { last_backup_at: null, counters: {}, signals: [], ...patch } as unknown as OpsStatus;
  return { checked_at: NOW - HOUR, ok: true, error: null, consecutive_failures: 0, status, status_at: NOW - HOUR };
}
const signal = (code: string, metrics: Record<string, number> = {}) => ({ code, severity: 'warning', metrics });

/** An app reporting everything: a backup, a copy of it and a passed verification. */
const FULL = doc({
  last_backup_at: '2026-11-29T05:23:00Z',
  counters: {
    second_copy_at_ms: NOW - 6 * HOUR, second_copy_backup_at_ms: NOW - 7 * HOUR,
    backup_verify_at_ms: NOW - 2 * HOUR, backup_verify_ok: 1, backup_verify_backup_at_ms: NOW - 7 * HOUR,
  },
});

describe("an app's backup facts", () => {
  it('are what its last status reports: its last backup, its second copy and its verification', () => {
    expect(appBackup('tasks', FULL)).toEqual({
      entry: 'tasks',
      status_at: '2026-11-29T11:00:00.000Z',
      last_backup_at: '2026-11-29T05:23:00Z',
      second_copy: { status: null, copied_at: '2026-11-29T06:00:00.000Z', backup_at: '2026-11-29T05:00:00.000Z', failure: '', stale: false },
      verification: { result: 'passed', finished_at: '2026-11-29T10:00:00.000Z', backup_at: '2026-11-29T05:00:00.000Z' },
    });
  });

  it('infer nothing: no status, or a status reporting none of it, is null; a counter that is no instant is no time', () => {
    expect(appBackup('fleet', undefined)).toEqual({ entry: 'fleet', status_at: null, last_backup_at: null, second_copy: null, verification: null });
    expect(appBackup('fleet', { ...doc({}), status: null })).toMatchObject({ second_copy: null, verification: null });
    expect(appBackup('fleet', doc({}))).toEqual({ entry: 'fleet', status_at: '2026-11-29T11:00:00.000Z', last_backup_at: null, second_copy: null,
      verification: null });
    for (const bad of [-1, 1.5, Number.NaN, 9e15]) {
      expect(appBackup('tasks', doc({ counters: { second_copy_at_ms: bad, backup_verify_at_ms: bad, backup_verify_ok: 1, backup_verify_backup_at_ms: NOW } })),
        String(bad)).toMatchObject({ second_copy: null, verification: null });
    }
  });

  it("report a failed copy by its code, a stale one, and a failed verification by its counter or its warning", () => {
    const failed = appBackup('watch', doc({ signals: [signal('second_copy_failed', { quota_exceeded: 1 })] } as Partial<OpsStatus>));
    expect(failed.second_copy).toEqual({ status: null, copied_at: null, backup_at: null, failure: 'quota_exceeded', stale: false });
    // A warning without its code still says the job failed.
    expect(appBackup('watch', doc({ signals: [signal('second_copy_failed')] } as Partial<OpsStatus>)).second_copy?.failure).toBe('unknown');
    const stale = appBackup('links', doc({ ...FULL.status, signals: [signal('second_copy_stale', { age_seconds: 300_000, has_copy: 1 })] } as Partial<OpsStatus>));
    expect(stale.second_copy).toMatchObject({ copied_at: '2026-11-29T06:00:00.000Z', failure: '', stale: true });
    const none = appBackup('links', doc({ signals: [signal('second_copy_stale', { has_copy: 0 })] } as Partial<OpsStatus>));
    expect(none.second_copy).toEqual({ status: null, copied_at: null, backup_at: null, failure: '', stale: true });
    const counters = { ...FULL.status?.counters, backup_verify_ok: 0 };
    expect(appBackup('tasks', doc({ counters })).verification?.result).toBe('failed');
    expect(appBackup('tasks', doc({ ...FULL.status, signals: [signal('backup_verify_failed', { part_missing: 1 })] } as Partial<OpsStatus>)).verification?.result)
      .toBe('failed');
  });
});

describe("Home's own backup facts", () => {
  it('are its second copy at the moment and its newest verification', () => {
    const ok = { status: 'ok' as const, copied_at: NOW - HOUR, backup_at: NOW - 2 * HOUR, code: null, since: NOW - 30 * HOUR };
    expect(homeSecondCopy(ok, NOW)).toEqual({ status: 'ok', copied_at: '2026-11-29T11:00:00.000Z', backup_at: '2026-11-29T10:00:00.000Z', failure: '', stale: false });
    expect(homeSecondCopy(ok, NOW - 2 * HOUR + BACKUP_STALE_MS + 1).stale).toBe(true);
    expect(homeSecondCopy({ ...ok, status: 'failed', code: 'caller_not_allowed' }, NOW)).toMatchObject({ status: 'failed', failure: 'caller_not_allowed' });
    expect(homeSecondCopy({ status: 'not_configured', copied_at: null, backup_at: null, code: null, since: null }, NOW))
      .toEqual({ status: 'not_configured', copied_at: null, backup_at: null, failure: '', stale: false });
    const verify: VerifyResult = { run_id: 'op-synthetic', prefix: 'backups/2026-11-29T054700Z/', backup_at: NOW - 6 * HOUR, started_at: NOW - HOUR,
      counters: { parts: 3, rows: 9, bytes: 99, failed_parts: 0 }, failures: {}, code: null, finished_at: NOW - HOUR + 2000 };
    expect(homeVerification(verify)).toEqual({ result: 'passed', finished_at: '2026-11-29T11:00:02.000Z', backup_at: '2026-11-29T06:00:00.000Z' });
    expect(homeVerification({ ...verify, code: 'part_missing' })?.result).toBe('failed');
    expect(homeVerification(null)).toBeNull();
    expect(homeVerification(undefined)).toBeNull();
  });
});

describe('the backup overview', () => {
  it("lists Home's own and every ops-v1 app's in the registry's order, as dashboard.ui.v1 says, bounded by the registry", () => {
    const listed = REGISTRY.entries.filter((entry) => entry.status.type === 'ops_v1' || entry.status.type === 'self').map((entry) => entry.id);
    const statuses = Object.fromEntries(REGISTRY.entries.filter((entry) => entry.status.type === 'ops_v1').map((entry) => [entry.id, FULL]));
    const home = {
      last_backup_at: '2026-11-29T05:47:01.000Z',
      second_copy: homeSecondCopy({ status: 'ok', copied_at: NOW - HOUR, backup_at: NOW - 2 * HOUR, code: null, since: NOW - 30 * HOUR }, NOW),
      verification: null,
    };
    const overview = backupOverview(REGISTRY, statuses, home);
    expect(overview.name).toBe('backupOverview');
    expect(overview.apps.map((app) => app.entry)).toEqual(listed);
    expect(listed).toContain('home');
    expect(overview.apps.find((app) => app.entry === 'home')).toEqual({ entry: 'home', status_at: null, ...home });
    // Every app reporting everything: still a small answer, one entry per app, within the IDL's 32.
    expectWire(BackupOverviewSchema, overview);
    expect(overview.apps.length).toBeLessThanOrEqual(32);
    expect(new TextEncoder().encode(JSON.stringify(overview)).byteLength).toBeLessThan(8 * 1024);
    // An app Home has not read yet: its entry, all null.
    const unread = backupOverview(REGISTRY, {}, home);
    expectWire(BackupOverviewSchema, unread);
    expect(unread.apps.filter((app) => app.entry !== 'home').every((app) => app.status_at === null && app.second_copy === null)).toBe(true);
  });
});
