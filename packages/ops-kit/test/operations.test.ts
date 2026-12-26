/** The shared refusals, the pause rows and the wire helpers (src/operations.ts, src/wire.ts). */
import { describe, expect, it } from 'vitest';
import {
  activePause,
  applyPause,
  backupNowRefusal,
  HOUR_MS,
  InvalidInput,
  isCatalogCode,
  opsCall,
  parseRunId,
  parseRunOpInput,
  pauseRefusal,
  RECENT_BACKUP_MS,
  untilEffect,
  viaRefusal,
  type BackupNowCheck,
  type PauseMeta,
} from '../src/index.ts';
import { input, iso, NOW } from './helpers.ts';

const CHECK: BackupNowCheck = {
  blocked: null,
  startedToday: 0,
  perUtcDay: 1,
  active: false,
  lastComplete: NOW - 2 * 24 * HOUR_MS,
};

describe('backupNowRefusal', () => {
  it("refuses in its order: an argument, the app's reason, the daily cap, a job, a recent backup", () => {
    const none = { target: undefined, until: undefined };
    expect(backupNowRefusal({ target: 'x', until: undefined }, { ...CHECK, blocked: 'backup_unconfigured' }, NOW)).toBe(
      'invalid_argument',
    );
    expect(backupNowRefusal({ target: undefined, until: iso(NOW) }, CHECK, NOW)).toBe('invalid_argument');
    expect(backupNowRefusal(none, { ...CHECK, blocked: 'store_empty', startedToday: 1 }, NOW)).toBe('store_empty');
    expect(backupNowRefusal(none, { ...CHECK, startedToday: 1, active: true }, NOW)).toBe('daily_cap');
    expect(backupNowRefusal(none, { ...CHECK, active: true, lastComplete: NOW }, NOW)).toBe('busy');
    expect(backupNowRefusal(none, { ...CHECK, lastComplete: NOW - RECENT_BACKUP_MS + 1 }, NOW)).toBe('recent_backup');
    expect(backupNowRefusal(none, { ...CHECK, lastComplete: NOW - RECENT_BACKUP_MS }, NOW)).toBeNull();
    expect(backupNowRefusal(none, { ...CHECK, lastComplete: null }, NOW)).toBeNull();
  });
});

describe('pauses', () => {
  it('take an until within their bound and no target; an until in the past ends the pause', () => {
    expect(pauseRefusal({ target: undefined, until: undefined }, 24, NOW)).toBe('invalid_argument');
    expect(pauseRefusal({ target: 'x', until: iso(NOW + HOUR_MS) }, 24, NOW)).toBe('invalid_argument');
    expect(pauseRefusal({ target: undefined, until: iso(NOW + 24 * HOUR_MS + 1) }, 24, NOW)).toBe('until_too_far');
    expect(pauseRefusal({ target: undefined, until: iso(NOW + 24 * HOUR_MS) }, 24, NOW)).toBeNull();
    expect(pauseRefusal({ target: undefined, until: iso(NOW - HOUR_MS) }, 24, NOW)).toBeNull();
  });

  it('live in three meta rows: a replacement keeps its beginning, an end removes them', () => {
    const rows = new Map<string, string>();
    const meta: PauseMeta = {
      getMeta: (key) => rows.get(key) ?? null,
      setMeta: (key, value) => void rows.set(key, value),
      deleteMeta: (...keys) => {
        for (const key of keys) rows.delete(key);
      },
    };
    const keys = { run: 'x_paused_run', until: 'x_paused_until', since: 'x_paused_since' };
    expect(activePause(meta, keys, NOW)).toBeNull();
    expect(applyPause(meta, keys, 'op-1', NOW + HOUR_MS, NOW)).toEqual({});
    expect(applyPause(meta, keys, 'op-2', NOW + 2 * HOUR_MS, NOW + 1000)).toEqual({});
    expect(activePause(meta, keys, NOW + 1000)).toEqual({ until: NOW + 2 * HOUR_MS, since: NOW });
    expect(rows.get(keys.run)).toBe('op-2');
    expect(activePause(meta, keys, NOW + 2 * HOUR_MS)).toBeNull();
    expect(applyPause(meta, keys, 'op-3', NOW, NOW + 2000)).toEqual({ ended: 1 });
    expect(rows.size).toBe(0);
    expect(applyPause(meta, keys, 'op-4', NOW, NOW + 3000)).toEqual({ ended: 0 });

    const start = NOW + 3 * HOUR_MS;
    applyPause(meta, keys, 'op-5', start + 2 * HOUR_MS, start);
    applyPause(meta, keys, 'op-6', start + HOUR_MS, start + 1000);
    expect(activePause(meta, keys, start + 1000)).toEqual({ since: start, until: start + HOUR_MS });
    const next = start + HOUR_MS;
    applyPause(meta, keys, 'op-7', next + HOUR_MS, next);
    expect(activePause(meta, keys, next)).toEqual({ since: next, until: next + HOUR_MS });
  });

  it('report their effect only for an until after the run started', () => {
    expect(untilEffect({ input: JSON.stringify({ until: iso(NOW + HOUR_MS) }), startedAt: NOW })).toBe(NOW + HOUR_MS);
    expect(untilEffect({ input: JSON.stringify({ until: iso(NOW) }), startedAt: NOW })).toBeNull();
    expect(untilEffect({ input: JSON.stringify({ until: null }), startedAt: NOW })).toBeNull();
  });
});

describe('callers and the wire', () => {
  it('refuses a caller an operation does not name', () => {
    expect(viaRefusal({ via: ['owner_home'] }, 'agent')).toBe('owner_home_only');
    expect(viaRefusal({ via: ['owner_home'] }, 'owner_home')).toBeNull();
    expect(viaRefusal({ via: null }, 'agent')).toBeNull();
    expect(viaRefusal(undefined, 'agent')).toBeNull();
  });

  it('reads inputs strictly and keeps only ops-v1 codes in a rejection', async () => {
    expect(parseRunOpInput(input('op-2026-11-28-0000aaaa')).op).toBe('backup_now');
    expect(() => parseRunOpInput(input('op-2026-11-28-0000aaaa', { via: 'cron' }))).toThrow(InvalidInput);
    expect(parseRunId('op-2026-11-28-0000aaaa')).toBe('op-2026-11-28-0000aaaa');
    expect(() => parseRunId('UPPER')).toThrow(InvalidInput);
    expect(isCatalogCode('run_lost')).toBe(true);
    expect(isCatalogCode('Not A Code')).toBe(false);
    await expect(opsCall(() => Promise.reject(new InvalidInput()))).rejects.toThrow('invalid_input');
    await expect(opsCall(() => Promise.reject(new Error('SQLITE_FULL')))).rejects.toThrow('unavailable');
  });
});
