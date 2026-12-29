/**
 * The BackupService views (src/status.ts): the daily job's states, a restore, a second copy, a verification and the
 * refusals, written as the wire profile writes common.backup.v1 (unset values left out). Synthetic values only.
 */
import { expect, it } from 'vitest';
import {
  backupStatusView,
  restoreView,
  RESTORE_REFUSALS,
  secondCopyView,
  verificationView,
  wireTime,
  type RestoreState,
} from '../src/index.ts';
import { NOW, PREFIX } from './helpers.ts';

it('writes whole seconds without a fraction and others with milliseconds', () => {
  expect(wireTime(NOW)).toBe('2026-11-28T05:23:00Z');
  expect(wireTime(NOW + 7)).toBe('2026-11-28T05:23:00.007Z');
});

it('answers every state of the daily job, and unconfigured without a bucket', () => {
  expect(backupStatusView(null)).toEqual({ name: 'backupStatus', state: 'unconfigured' });
  expect(backupStatusView({ status: 'never', last_backup_at: null, last_key: '', since: null })).toEqual({
    name: 'backupStatus',
    state: 'never',
  });
  expect(backupStatusView({ status: 'ok', last_backup_at: NOW, last_key: PREFIX, since: NOW })).toEqual({
    name: 'backupStatus',
    state: 'succeeded',
    last_backup_time: '2026-11-28T05:23:00Z',
    last_backup: PREFIX,
  });
  expect(backupStatusView({ status: 'running', last_backup_at: NOW, last_key: PREFIX, since: NOW }).state).toBe(
    'running',
  );
  expect(backupStatusView({ status: 'failed', last_backup_at: null, last_key: '', since: NOW }).state).toBe('failed');
});

it('adds the restore, the second copy and the verification only when the app has them', () => {
  const facts = { status: 'ok', last_backup_at: NOW, last_key: PREFIX, since: NOW } as const;
  const copy = secondCopyView({ status: 'ok', copied_at: NOW + 60_000, backup_at: NOW, code: null }, false);
  const verification = verificationView({ finished_at: NOW + 120_000, backup_at: NOW, code: null });
  expect(backupStatusView(facts, { restore: null, second_copy: copy, verification })).toEqual({
    name: 'backupStatus',
    state: 'succeeded',
    last_backup_time: '2026-11-28T05:23:00Z',
    last_backup: PREFIX,
    second_copy: { state: 'succeeded', copy_time: '2026-11-28T05:24:00Z', backup_time: '2026-11-28T05:23:00Z' },
    verification: { result: 'passed', end_time: '2026-11-28T05:25:00Z', backup_time: '2026-11-28T05:23:00Z' },
  });
  expect(verificationView(null)).toBeNull();
  expect(verificationView({ finished_at: NOW, backup_at: NOW, code: 'part_missing' })?.result).toBe('failed');
});

it('names every second copy state and keeps a failure code, staleness and the files found gone', () => {
  expect(secondCopyView({ status: 'not_configured', copied_at: null, backup_at: null, code: null }, false)).toEqual({
    state: 'not_configured',
  });
  expect(secondCopyView({ status: 'failed', copied_at: null, backup_at: null, code: 'quota_exceeded' }, true)).toEqual({
    state: 'failed',
    error_code: 'quota_exceeded',
    stale: true,
  });
  const copied = { status: 'ok', copied_at: NOW, backup_at: NOW, code: null } as const;
  expect(secondCopyView({ ...copied, missing: 2 }, false)).toMatchObject({ state: 'succeeded', missing_file_count: 2 });
  expect(secondCopyView({ ...copied, missing: 0 }, false)).not.toHaveProperty('missing_file_count');
  for (const status of ['waiting', 'copying'] as const) {
    expect(secondCopyView({ status, copied_at: null, backup_at: null, code: null }, false).state).toBe(status);
  }
});

it('writes a running restore with its progress and an ended one with its tables', () => {
  const state: RestoreState = {
    backup: PREFIX,
    phase: 'running',
    started_at: NOW + 1000,
    finished_at: null,
    backup_created_at: '2026-11-28T05:23:00.000Z',
    schema_version: 3,
    tables: [],
    next: { table: 0, part: 0 },
    loaded: {},
    errors: 0,
    error_code: '',
    verification: null,
  };
  expect(restoreView(state, { loaded: 0, total: 4 })).toEqual({
    backup: PREFIX,
    state: 'running',
    start_time: '2026-11-28T05:23:01Z',
    backup_time: '2026-11-28T05:23:00Z',
    part_count: 4,
  });
  const ended: RestoreState = {
    ...state,
    phase: 'failed',
    finished_at: NOW + 5000,
    error_code: 'row_mismatch',
    verification: [
      { name: 'items', expected: 3, restored: 2, ok: false },
      { name: 'empty', expected: 0, restored: 0, ok: true },
    ],
  };
  expect(restoreView(ended, { loaded: 4, total: 4 })).toEqual({
    backup: PREFIX,
    state: 'failed',
    start_time: '2026-11-28T05:23:01Z',
    end_time: '2026-11-28T05:23:05Z',
    backup_time: '2026-11-28T05:23:00Z',
    loaded_part_count: 4,
    part_count: 4,
    error_code: 'row_mismatch',
    tables: [{ table: 'items', expected_row_count: 3, restored_row_count: 2 }, { table: 'empty' }],
  });
  expect(
    restoreView({ ...ended, phase: 'done', error_code: '', backup_created_at: '' }, { loaded: 4, total: 4 }),
  ).not.toHaveProperty('backup_time');
});

it('refuses with the shared reasons', () => {
  expect(RESTORE_REFUSALS.invalid_backup).toEqual({ reason: 'BAD_REQUEST', code: 3 });
  expect(RESTORE_REFUSALS.backup_unreadable.reason).toBe('BACKUP_UNSUPPORTED');
  expect(RESTORE_REFUSALS.restore_running).toEqual({ reason: 'RESTORE_RUNNING', code: 14 });
});
