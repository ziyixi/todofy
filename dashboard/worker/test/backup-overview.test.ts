/**
 * The owner API's backup facts (src/backup-overview.ts): an app's backup as its last ops-v1 status reported it (its last
 * backup, its second copy's counters and warnings, its verification's counters and warning), as common.backup.v1's
 * BackupStatus, nothing inferred when it reports none or a counter is no instant; and the overview over the real
 * registry, Home's own and every ops-v1 app's in the registry's order, as dashboard.ui.v1 BackupOverview says and
 * bounded by the registry. Synthetic values only.
 */
import type { BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_wire';
import { BackupOverviewSchema } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import type { AppBackup, BackupOverview } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import { describe, expect, it } from 'vitest';
import { appBackup, backupOverview } from '../src/backup-overview.ts';
import type { StatusDoc } from '../src/docs.ts';
import { REGISTRY } from '../src/registry.ts';
import { VERIFY_DUE_CODE, VERIFY_DUE_DAYS, verifyDueConditions } from '../src/verify-due.ts';
import { expectWire } from './wire-conformance.ts';

const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const HOUR = 3_600_000;

/** A stored status of `patch` (only what the backup facts read), read an hour ago. */
function doc(patch: Partial<OpsStatus>): StatusDoc {
  const status = { last_backup_at: null, counters: {}, signals: [], ...patch } as unknown as OpsStatus;
  return { checked_at: NOW - HOUR, ok: true, error: null, consecutive_failures: 0, status, status_at: NOW - HOUR };
}
const signal = (code: string, metrics: Record<string, number> = {}) => ({ code, metrics });

/** An app reporting everything: a backup, a copy of it and a passed verification. */
const FULL = doc({
  last_backup_at: '2026-11-29T05:23:00Z',
  counters: {
    second_copy_at_ms: NOW - 6 * HOUR,
    second_copy_backup_at_ms: NOW - 7 * HOUR,
    backup_verify_at_ms: NOW - 2 * HOUR,
    backup_verify_ok: 1,
    backup_verify_backup_at_ms: NOW - 7 * HOUR,
  },
});

describe("an app's backup facts", () => {
  it('are what its last status reports: its last backup, its second copy and its verification', () => {
    expect(appBackup('tasks', FULL)).toEqual({
      entry: 'tasks',
      status_at: '2026-11-29T11:00:00.000Z',
      backup: {
        name: 'backupStatus',
        last_backup_time: '2026-11-29T05:23:00Z',
        second_copy: { copy_time: '2026-11-29T06:00:00Z', backup_time: '2026-11-29T05:00:00Z' },
        verification: { result: 'passed', end_time: '2026-11-29T10:00:00Z', backup_time: '2026-11-29T05:00:00Z' },
      },
    });
    // An app writing milliseconds: the wire profile's form.
    expect(appBackup('tasks', doc({ last_backup_at: '2026-11-29T05:23:00.000Z' })).backup?.last_backup_time).toBe(
      '2026-11-29T05:23:00Z',
    );
    expect(appBackup('tasks', doc({ last_backup_at: '2026-11-29T05:23:00.250Z' })).backup?.last_backup_time).toBe(
      '2026-11-29T05:23:00.250Z',
    );
  });

  it('infer nothing: no status, or a status reporting none of it, is null; a counter that is no instant is no time', () => {
    expect(appBackup('fleet', undefined)).toEqual({ entry: 'fleet', status_at: null });
    expect(appBackup('fleet', { ...doc({}), status: null })).toEqual({
      entry: 'fleet',
      status_at: '2026-11-29T11:00:00.000Z',
    });
    expect(appBackup('fleet', doc({}))).toEqual({
      entry: 'fleet',
      status_at: '2026-11-29T11:00:00.000Z',
      backup: { name: 'backupStatus' },
    });
    expect(appBackup('fleet', doc({ last_backup_at: 'not a time' })).backup).toEqual({ name: 'backupStatus' });
    for (const bad of [-1, 1.5, Number.NaN, 9e15]) {
      expect(
        appBackup(
          'tasks',
          doc({
            counters: {
              second_copy_at_ms: bad,
              backup_verify_at_ms: bad,
              backup_verify_ok: 1,
              backup_verify_backup_at_ms: NOW,
            },
          }),
        ),
        String(bad),
      ).toEqual({ entry: 'tasks', status_at: '2026-11-29T11:00:00.000Z', backup: { name: 'backupStatus' } });
    }
  });

  it('report the files a check of the copy found gone, whatever else the app says of the copy', () => {
    const missing = signal('second_copy_missing', { copy_missing: 2 });
    // The check comes before a new copy, so the app names its newest copy beside the warning.
    expect(appBackup('tasks', doc({ ...FULL.status, signals: [missing] })).backup?.second_copy).toEqual({
      copy_time: '2026-11-29T06:00:00Z',
      backup_time: '2026-11-29T05:00:00Z',
      missing_file_count: 2,
    });
    expect(appBackup('tasks', doc({ signals: [missing] })).backup?.second_copy).toEqual({ missing_file_count: 2 });
    // A warning without its count still says that files are gone.
    expect(appBackup('tasks', doc({ signals: [signal('second_copy_missing')] })).backup?.second_copy).toEqual({
      missing_file_count: 1,
    });
    const both = [signal('second_copy_failed', { storage_error: 1 }), missing];
    expect(appBackup('tasks', doc({ signals: both })).backup?.second_copy).toEqual({
      error_code: 'storage_error',
      missing_file_count: 2,
    });
  });

  it('report a failed copy by its code, a stale one, and a failed verification by its counter or its warning', () => {
    const failed = appBackup('watch', doc({ signals: [signal('second_copy_failed', { quota_exceeded: 1 })] }));
    expect(failed.backup?.second_copy).toEqual({ error_code: 'quota_exceeded' });
    // A warning without its code still says the job failed.
    expect(appBackup('watch', doc({ signals: [signal('second_copy_failed')] })).backup?.second_copy?.error_code).toBe(
      'unknown',
    );
    const stale = appBackup(
      'links',
      doc({
        ...FULL.status,
        signals: [signal('second_copy_stale', { age_seconds: 300_000, has_copy: 1 })],
      }),
    );
    expect(stale.backup?.second_copy).toEqual({
      copy_time: '2026-11-29T06:00:00Z',
      backup_time: '2026-11-29T05:00:00Z',
      stale: true,
    });
    const none = appBackup('links', doc({ signals: [signal('second_copy_stale', { has_copy: 0 })] }));
    expect(none.backup?.second_copy).toEqual({ stale: true });
    const counters = { ...FULL.status?.counters, backup_verify_ok: 0 };
    expect(appBackup('tasks', doc({ counters })).backup?.verification?.result).toBe('failed');
    expect(
      appBackup('tasks', doc({ ...FULL.status, signals: [signal('backup_verify_failed', { part_missing: 1 })] })).backup
        ?.verification?.result,
    ).toBe('failed');
  });
});

describe('the backup overview', () => {
  it("lists Home's own and every ops-v1 app's in the registry's order, as dashboard.ui.v1 says, bounded by the registry", () => {
    const listed = REGISTRY.entries
      .filter((entry) => entry.status.type === 'ops_v1' || entry.status.type === 'self')
      .map((entry) => entry.id);
    const statuses = Object.fromEntries(
      REGISTRY.entries.filter((entry) => entry.status.type === 'ops_v1').map((entry) => [entry.id, FULL]),
    );
    const home: BackupStatus = {
      name: 'backupStatus',
      state: 'succeeded',
      last_backup_time: '2026-11-29T05:47:01Z',
      last_backup: 'backups/2026-11-29T054700Z/',
      second_copy: { state: 'succeeded', copy_time: '2026-11-29T11:00:00Z', backup_time: '2026-11-29T10:00:00Z' },
    };
    const overview = backupOverview(REGISTRY, statuses, home);
    expect(overview.name).toBe('backupOverview');
    expect(overview.apps.map((app) => app.entry)).toEqual(listed);
    expect(listed).toContain('home');
    expect(overview.apps.find((app) => app.entry === 'home')).toEqual({ entry: 'home', status_at: null, backup: home });
    // Every app reporting everything: still a small answer, one entry per app, within the IDL's 32.
    expectWire(BackupOverviewSchema, overview);
    expect(overview.apps.length).toBeLessThanOrEqual(32);
    expect(new TextEncoder().encode(JSON.stringify(overview)).byteLength).toBeLessThan(8 * 1024);
    // An app Home has not read yet: its entry, all null.
    const unread = backupOverview(REGISTRY, {}, home);
    expectWire(BackupOverviewSchema, unread);
    expect(
      unread.apps
        .filter((app) => app.entry !== 'home')
        .every((app) => app.status_at === null && app.backup === undefined),
    ).toBe(true);
  });

  it('lists an entry whose probe reads an OpsStatus (body ops_v1, a private app), and no other probed one', () => {
    const probed = (id: string, body: boolean): (typeof REGISTRY.entries)[number] => ({
      id,
      name: id,
      description: '合成私人服务',
      domain: 'platform',
      group: 'services',
      icon: 'server',
      accent: 'teal',
      url: `https://${id}.ziyixi.science/`,
      access: true,
      status: {
        type: 'public_http',
        enabled: true,
        url: `https://${id}.ziyixi.science/healthz/ops`,
        expect: [200],
        content_type: 'application/json',
        outside_access: true,
        ...(body ? { body: 'ops_v1' as const } : {}),
      },
      tile_metric: null,
      order: 95,
    });
    const registry = {
      ...REGISTRY,
      entries: [...REGISTRY.entries, probed('demo-ops', true), probed('demo-plain', false)],
    };
    const overview = backupOverview(registry, { 'demo-ops': FULL }, { name: 'backupStatus', state: 'unconfigured' });
    expect(overview.apps.at(-1)).toEqual(appBackup('demo-ops', FULL));
    expect(overview.apps.map((app) => app.entry)).not.toContain('demo-plain');
  });
});

describe('verification due (src/verify-due.ts)', () => {
  const DAY = 24 * HOUR;
  const app = (entry: string, lastBackupTime: string | null, verifiedAgoDays: number | null): AppBackup => ({
    entry,
    status_at: null,
    backup: {
      name: 'backupStatus',
      ...(lastBackupTime === null ? {} : { last_backup_time: lastBackupTime }),
      ...(verifiedAgoDays === null
        ? {}
        : {
            verification: {
              result: 'passed',
              end_time: new Date(NOW - verifiedAgoDays * DAY).toISOString(),
              backup_time: '2026-11-01T00:00:00Z',
            },
          }),
    },
  });

  it('asks for a verification of each verifying app whose newest one is too old or missing, Home under its own source', () => {
    const overview: BackupOverview = {
      name: 'backupOverview',
      apps: [
        app('home', '2026-11-29T05:00:00Z', null),
        app('tasks', '2026-11-29T10:00:00Z', VERIFY_DUE_DAYS + 10),
        app('personal-mcp', '2026-11-29T10:00:00Z', 2),
        app('links', '2026-11-29T10:00:00Z', null),
      ],
    };
    expect(
      REGISTRY.operations
        .filter((operation) => operation.id === 'backup_verify')
        .map((operation) => operation.entry)
        .sort(),
    ).toEqual(['home', 'personal-mcp', 'tasks']);
    expect(verifyDueConditions(REGISTRY, overview, NOW)).toEqual([
      { source: 'dashboard', code: VERIFY_DUE_CODE, metrics: { has_verify: 0 }, since: null },
      {
        source: 'tasks',
        code: VERIFY_DUE_CODE,
        metrics: { has_verify: 1, age_seconds: (VERIFY_DUE_DAYS + 10) * 86_400 },
        since: null,
      },
    ]);
  });

  it('asks nothing of an app without a complete backup, nor within the bound', () => {
    const overview: BackupOverview = {
      name: 'backupOverview',
      apps: [app('tasks', null, null), app('personal-mcp', '2026-11-29T10:00:00Z', VERIFY_DUE_DAYS - 1)],
    };
    expect(verifyDueConditions(REGISTRY, overview, NOW)).toEqual([]);
  });
});
