/** status() and the guard in meta rows (src/status.ts), with and without shed support. */
import { describe, expect, it } from 'vitest';
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import {
  causeMetrics,
  accessSignals,
  activeShed,
  GUARD_KEYS,
  guardAnswer,
  HOUR_MS,
  joinParts,
  normalGuard,
  setGuardRows,
  statusSignal,
  statusTime,
  uiUrl,
  writeStatus,
  type PauseMeta,
  type ShedRules,
  type StatusFrame,
} from '../src/index.ts';
import { NOW } from './helpers.ts';

/** meta rows in memory, with every write the guard made. */
function rows(initial: Record<string, string> = {}): PauseMeta & { held: Map<string, string>; writes: string[] } {
  const held = new Map(Object.entries(initial));
  const writes: string[] = [];
  return {
    held,
    writes,
    getMeta: (key) => held.get(key) ?? null,
    setMeta: (key, value) => {
      writes.push(`set ${key}`);
      held.set(key, value);
    },
    deleteMeta: (...keys) => {
      writes.push(`delete ${keys.join(' ')}`);
      for (const key of keys) held.delete(key);
    },
  };
}

const SHEDDING: ShedRules = { deferred: ['synthetic_sweep', 'synthetic_poll'], maxAheadSeconds: 6 * 3600 };
const CARDS = {
  a_note: 'nothing',
  b_note: 'nothing',
  c_late: 'later',
  maintenance_mode: 'now',
  synthetic_late: 'later',
  synthetic_lost: 'now',
  synthetic_note: 'nothing',
  synthetic_unread: 'later',
  y_lost: 'now',
  z_late: 'later',
} as const;
const FRAME: StatusFrame<typeof CARDS> = {
  app: 'synthetic',
  cards: CARDS,
  now: NOW + 987,
  host: 'synthetic.example.com',
  capabilities: ['op_catalog'],
  knownModes: { maintenance: false, quiet: true },
};

describe('the status pieces', () => {
  it('says which settings of the login are wrong, and nothing when none is', () => {
    expect(accessSignals([])).toEqual([]);
    expect(accessSignals(['access_issuer', 'dev_auth_bypass'])).toEqual([
      statusSignal('access_not_configured', { access_issuer: 1, dev_auth_bypass: 1 }),
    ]);
  });

  it('write timestamps to the second, signals with an optional since, and only a plain https URL', () => {
    expect(statusTime(NOW + 999)).toBe('2026-11-28T12:00:00Z');
    expect(statusSignal('synthetic_late', { hours: 3 }, NOW - HOUR_MS + 5).since).toBe('2026-11-28T11:00:00Z');
    expect(statusSignal('synthetic_late').since).toBeUndefined();
    expect(uiUrl('synthetic.example.com')).toBe('https://synthetic.example.com/');
    expect(uiUrl('Synthetic.Example.com')).toBeUndefined();
    expect(uiUrl(null)).toBeUndefined();
    expect(uiUrl('synthetic.example.com', '/_/')).toBe('https://synthetic.example.com/_/');
  });

  it('says why things failed by the codes of the app, the most frequent first, and no more than fit', () => {
    expect(causeMetrics([])).toEqual({});
    expect(
      Object.entries(
        causeMetrics([
          ['timeout', 1],
          ['HTTP-error', 2],
          [null, 4],
          ['', 1],
          ['timeout', 2],
        ]),
      ),
    ).toEqual([
      ['cause_timeout', 3],
      ['cause_http_error', 2],
    ]);
    const many = Array.from({ length: 20 }, (_, index) => [`code_${index.toString()}`, index] as const);
    expect(Object.values(causeMetrics(many))).toEqual([19, 18, 17, 16, 15, 14, 13, 12]);
  });
});

describe('writeStatus', () => {
  it('takes the order from the cards: what costs the owner most first, then by code', () => {
    const { signals } = writeStatus(FRAME, () => ({
      modes: { maintenance: false },
      signals: (['b_note', 'z_late', 'a_note', 'y_lost', 'c_late'] as const).map((code) => statusSignal(code)),
      counters: {},
    }));
    expect(signals.map(({ code }) => code)).toEqual(['y_lost', 'c_late', 'z_late', 'a_note', 'b_note']);
  });

  it('refuses to compile a code without a card, and sends one that comes from outside all the same', () => {
    const read = () => ({ modes: { maintenance: false }, signals: [statusSignal('synthetic_new')], counters: {} });
    // @ts-expect-error -- `synthetic_new` has no card.
    const status = writeStatus(FRAME, read);
    expect(status).toMatchObject({ health: 'degraded', signals: [{ code: 'synthetic_new' }] });
  });

  it("writes the store's answer, its health from what its signals cost, at most the contract's number of signals", () => {
    const many = Array.from({ length: 20 }, () => statusSignal('synthetic_note'));
    const status = writeStatus(FRAME, () => ({
      modes: { maintenance: false, quiet: false },
      signals: [...many, statusSignal('synthetic_late', { hours: 2 })],
      counters: { synthetic_count: 4 },
      lastBackupAt: '2026-11-28T03:00:00Z',
    }));
    fromWire(OpsStatusSchema, status as never, { strict: true });
    expect(status).toMatchObject({
      version: 'ops-v1',
      app: 'synthetic',
      generated_at: '2026-11-28T12:00:00Z',
      ui_url: 'https://synthetic.example.com/',
      capabilities: ['op_catalog'],
      health: 'degraded',
      modes: { maintenance: false, quiet: false },
      guard: { level: 'normal' },
      counters: { synthetic_count: 4 },
      last_backup_at: '2026-11-28T03:00:00Z',
    });
    expect(status.signals).toHaveLength(16);
    expect(status.signals[0]?.code).toBe('synthetic_late');
  });

  it("joins what the app's parts say, and writes where its UI lies and its clock's milliseconds when asked to", () => {
    const status = writeStatus({ ...FRAME, uiPath: '/_/', milliseconds: true }, () => ({
      modes: { maintenance: false },
      ...joinParts(
        { counters: { synthetic_ready: 1 }, lastBackupAt: null },
        {
          counters: { synthetic_age: 5 },
          signals: [{ code: 'synthetic_late', since: '2026-11-28T11:00:00Z' }],
          lastBackupAt: '2026-11-28T03:00:00Z',
        },
        { signals: [{ code: 'synthetic_lost', metrics: { hours: 1 } }] },
        { jobs: [{ name: 'jobs/synthetic-backup', late: true, recent_runs: [] }] },
        { jobs: [{ name: 'jobs/synthetic-cleanup' }] },
      ),
    }));
    fromWire(OpsStatusSchema, status as never, { strict: true });
    expect(status).toMatchObject({
      generated_at: '2026-11-28T12:00:00.987Z',
      ui_url: 'https://synthetic.example.com/_/',
      counters: { synthetic_ready: 1, synthetic_age: 5 },
      last_backup_at: '2026-11-28T03:00:00Z',
      signals: [
        { code: 'synthetic_lost', metrics: { hours: 1 } },
        { code: 'synthetic_late', since: '2026-11-28T11:00:00Z' },
      ],
      jobs: [{ name: 'jobs/synthetic-backup', late: true }, { name: 'jobs/synthetic-cleanup' }],
    });
    expect(joinParts()).toEqual({ signals: [], counters: {}, jobs: [], lastBackupAt: undefined });
  });

  it('is down in maintenance, and when the app says that it does not work, and still says what it read', () => {
    const maintenance = writeStatus(FRAME, () => ({
      modes: { maintenance: true },
      signals: [statusSignal('maintenance_mode')],
      counters: { synthetic_count: 4 },
    }));
    const blind = writeStatus(FRAME, () => ({
      modes: { maintenance: false },
      down: true,
      signals: [statusSignal('synthetic_unread')],
      counters: { synthetic_count: 4 },
    }));
    for (const status of [maintenance, blind]) {
      fromWire(OpsStatusSchema, status as never, { strict: true });
      expect(status).toMatchObject({ health: 'down', counters: { synthetic_count: 4 } });
    }
    expect([maintenance.modes, blind.modes]).toEqual([{ maintenance: true }, { maintenance: false }]);
  });

  it('is ok with information only, and leaves out a URL the contract refuses and a backup never made', () => {
    const status = writeStatus({ ...FRAME, host: 'bad host' }, () => ({
      modes: { maintenance: false },
      signals: [statusSignal('synthetic_note')],
      counters: {},
      lastBackupAt: null,
    }));
    expect(status.health).toBe('ok');
    expect(status.ui_url).toBeNull();
    expect(status.last_backup_at).toBeNull();
  });

  it('is down with the known modes and status_unavailable when the store cannot answer or breaks the contract', () => {
    const failing = writeStatus(FRAME, () => {
      throw new Error('synthetic storage reset');
    });
    const broken = writeStatus(FRAME, () => ({ modes: {}, signals: [], counters: { 'Not A Code': 1 } }));
    for (const status of [failing, broken]) {
      fromWire(OpsStatusSchema, status as never, { strict: true });
      expect(status).toMatchObject({
        health: 'down',
        modes: { maintenance: false, quiet: true },
        guard: { level: 'normal' },
        counters: {},
        capabilities: ['op_catalog'],
      });
      expect(status.signals.map((signal) => signal.code)).toEqual(['status_unavailable']);
    }
  });
});

describe('the guard with shed support', () => {
  const until = (hours: number) => statusTime(NOW + hours * HOUR_MS);
  const shed = (hours: number, reason = 'synthetic_load') => ({ level: 'shed', reason, until: until(hours) });

  it('stores a shed within its bound and answers it with the jobs it defers', () => {
    const meta = rows();
    expect(setGuardRows(meta, shed(2), NOW, SHEDDING)).toEqual({
      ok: {
        level: 'shed',
        reason: 'synthetic_load',
        until: until(2),
        set_at: statusTime(NOW),
        deferred: ['synthetic_sweep', 'synthetic_poll'],
      },
    });
    expect(meta.writes).toEqual([`set ${GUARD_KEYS.reason}`, `set ${GUARD_KEYS.until}`, `set ${GUARD_KEYS.setAt}`]);
    expect(activeShed(meta, NOW + HOUR_MS)).toEqual({ reason: 'synthetic_load', until: NOW + 2 * HOUR_MS, setAt: NOW });
  });

  it('keeps the same shed (and its set_at) and replaces another', () => {
    const meta = rows();
    setGuardRows(meta, shed(2), NOW, SHEDDING);
    meta.writes.length = 0;
    expect(setGuardRows(meta, shed(2), NOW + HOUR_MS, SHEDDING)).toMatchObject({ ok: { set_at: statusTime(NOW) } });
    expect(meta.writes).toEqual([]);
    setGuardRows(meta, shed(2, 'synthetic_capacity'), NOW + HOUR_MS, SHEDDING);
    expect(activeShed(meta, NOW + HOUR_MS)).toEqual({
      reason: 'synthetic_capacity',
      until: NOW + 2 * HOUR_MS,
      setAt: NOW + HOUR_MS,
    });
    expect(setGuardRows(meta, shed(3), NOW + HOUR_MS, SHEDDING)).toMatchObject({
      ok: { until: until(3), set_at: statusTime(NOW + HOUR_MS) },
    });
  });

  it('refuses an until in the past, at now, or past its bound, and input the contract refuses', () => {
    const meta = rows();
    for (const input of [shed(-1), shed(0), shed(7), shed(2, 'Not A Code'), { level: 'shed' }, 'shed'])
      expect(setGuardRows(meta, input, NOW, SHEDDING)).toEqual({ error: 'invalid_input' });
    expect(setGuardRows(meta, shed(6), NOW, SHEDDING)).toHaveProperty('ok.level', 'shed');
  });

  it('clears the rows on normal, and reads a shed whose until passed as normal', () => {
    const meta = rows();
    setGuardRows(meta, shed(2), NOW, SHEDDING);
    expect(guardAnswer(meta, NOW + 2 * HOUR_MS, SHEDDING)).toEqual(normalGuard());
    expect(setGuardRows(meta, { level: 'normal', reason: 'synthetic_ok', until: null }, NOW, SHEDDING)).toEqual({
      ok: normalGuard(),
    });
    expect(meta.held.size).toBe(0);
  });
});

describe('the guard without shed support', () => {
  const stored = {
    [GUARD_KEYS.reason]: 'old_load',
    [GUARD_KEYS.until]: String(NOW + HOUR_MS),
    [GUARD_KEYS.setAt]: '0',
  };

  it('refuses a shed, and reads normal whatever an older release stored', () => {
    const meta = rows(stored);
    expect(
      setGuardRows(meta, { level: 'shed', reason: 'synthetic_load', until: statusTime(NOW + HOUR_MS) }, NOW, null),
    ).toEqual({ error: 'invalid_input' });
    expect(guardAnswer(meta, NOW, null)).toEqual({
      level: 'normal',
      reason: null,
      until: null,
      set_at: null,
      deferred: [],
    });
    expect(meta.writes).toEqual([]);
  });

  it('clears an older release’s rows on normal, unless told not to write', () => {
    const held = rows(stored);
    expect(setGuardRows(held, { level: 'normal', reason: 'synthetic_ok', until: null }, NOW, null, false)).toEqual({
      ok: normalGuard(),
    });
    expect(held.held.size).toBe(3);
    const cleared = rows(stored);
    setGuardRows(cleared, { level: 'normal', reason: 'synthetic_ok', until: null }, NOW, null);
    expect(cleared.writes).toEqual([`delete ${GUARD_KEYS.reason} ${GUARD_KEYS.until} ${GUARD_KEYS.setAt}`]);
    expect(cleared.held.size).toBe(0);
  });
});
