/**
 * The quota (src/quota.ts) on node:sqlite: running totals, the tier-B refusal at the limit, the limit's fixed maximum,
 * the reconcile with a successful object scan, and the owner's UpdateQuota and UpdateNamespace (src/owner.ts).
 * Synthetic namespaces only.
 */
import { create } from '@ziyixi/proto/protobuf';
import {
  Namespace_Tier,
  NamespaceSchema,
  QuotaSchema,
  type Overview,
  type Quota,
} from '@ziyixi/proto/storage/ui/v1/overview_pb';
import { toWire } from '@ziyixi/proto/wire-json';
import { describe, expect, it, vi } from 'vitest';
import { handlers, type OwnerContext } from '../src/owner.ts';
import { DAYS_KEPT, MAX_QUOTA_BYTES, quotaState } from '../src/quota.ts';
import type { Scan } from '../src/scan.ts';
import { DAY_MS } from '../src/usage.ts';
import { ownerParts, sqliteStore, unreachedDropbox } from './sqlite.ts';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const transaction = (write: () => void): void => {
  write();
};

function succeeded(id: string, namespaces: readonly [string, number][]): Scan {
  return {
    id,
    state: 'succeeded',
    start: NOW,
    update: NOW,
    end: NOW,
    cursor: '',
    pages: 1,
    runs: 1,
    retries: 0,
    reason: '',
    objects: 0,
    bytes: namespaces.reduce((sum, [, bytes]) => sum + bytes, 0),
    namespaces: namespaces.map(([name, bytes]) => ({
      name,
      objects: 1,
      bytes,
      recentObjects: 0,
      recentBytes: 0,
      folders: [],
    })),
  };
}

describe('running totals and the limit', () => {
  it("keeps each namespace's bytes at the first call of a UTC day, for the days kept", () => {
    const { quota } = sqliteStore();
    quota.add('sample', 1000);
    quota.keepDay(NOW);
    quota.add('sample', 500);
    quota.add('home', 50);
    quota.keepDay(NOW + 60_000);
    quota.keepDay(NOW + DAY_MS);
    expect(quota.days('2026-11-28')).toEqual([
      { day: '2026-11-28', namespace: 'sample', bytes: 1000 },
      { day: '2026-11-29', namespace: 'home', bytes: 50 },
      { day: '2026-11-29', namespace: 'sample', bytes: 1500 },
    ]);
    // A restarted object asks again within the day: the opening total stays.
    const again = sqliteStore();
    again.quota.add('sample', 1);
    again.quota.keepDay(NOW);
    again.quota.add('sample', 1);
    ownerParts(again.store).quota.keepDay(NOW);
    expect(again.quota.days('2026-11-28')).toEqual([{ day: '2026-11-28', namespace: 'sample', bytes: 1 }]);
    quota.keepDay(NOW + (DAYS_KEPT + 1) * DAY_MS);
    expect(quota.days('2026-11-28').map((row) => row.day)).toEqual([
      '2026-11-29',
      '2026-11-29',
      '2027-11-29',
      '2027-11-29',
    ]);
  });

  it('adds a create and a replacement difference, never below zero, and sums every namespace by tier', () => {
    const { quota } = sqliteStore();
    quota.add('sample', 1000);
    quota.add('sample', -300);
    quota.add('home', 50);
    quota.add('home', -80);
    quota.add('tasks', 0);
    quota.setTier('sample', 'a');
    expect(quota.row('sample')).toMatchObject({ tier: 'a', bytes: 700 });
    expect(quota.row('home')).toMatchObject({ tier: 'b', bytes: 0 });
    expect(quota.row('tasks')).toMatchObject({ tier: 'b', bytes: 0, reconcile_time: 0 });
    expect(quota.facts()).toEqual({
      limit: MAX_QUOTA_BYTES,
      used: 700,
      tierBytes: { a: 700, b: 0 },
      namespaces: 2,
      state: 'ok',
      reconciled: 0,
    });
  });

  it("starts a BackupObjects namespace at its first tier and keeps the owner's later choice", () => {
    const { quota } = sqliteStore();
    quota.startTier('tasks-copies', 'a');
    expect(quota.row('tasks-copies')).toMatchObject({ tier: 'a', bytes: 0 });
    quota.add('tasks-copies', 40);
    quota.setTier('tasks-copies', 'b');
    quota.startTier('tasks-copies', 'a');
    expect(quota.row('tasks-copies')).toMatchObject({ tier: 'b', bytes: 40 });
    // A namespace that already wrote keeps its tier too.
    quota.add('sample', 10);
    quota.startTier('sample', 'a');
    expect(quota.row('sample')).toMatchObject({ tier: 'b', bytes: 10 });
  });

  it('keeps the limit at or below 500 GB, and refuses tier-B writes once the sum reaches it while tier A writes on', () => {
    const { quota } = sqliteStore();
    expect(MAX_QUOTA_BYTES).toBe(500_000_000_000);
    expect(quota.limit()).toBe(MAX_QUOTA_BYTES);
    for (const value of [MAX_QUOTA_BYTES + 1, -1, 1.5, Number.NaN])
      expect(() => {
        quota.setLimit(value);
      }).toThrow(expect.objectContaining({ reason: 'BAD_REQUEST' }) as Error);
    quota.setLimit(1000);
    quota.setTier('sample', 'a');
    quota.add('sample', 799);
    expect(quota.facts().state).toBe('ok');
    quota.add('home', 1);
    expect(quota.facts().state).toBe('warning');
    quota.refuseWrite('home');
    quota.add('sample', 200);
    expect(quota.facts()).toMatchObject({ used: 1000, state: 'exceeded' });
    expect(() => {
      quota.refuseWrite('home');
    }).toThrow(expect.objectContaining({ code: 8, reason: 'QUOTA_EXCEEDED', httpStatus: 507 }) as Error);
    // A namespace without a row is tier B.
    expect(() => {
      quota.refuseWrite('newcomer');
    }).toThrow(expect.objectContaining({ reason: 'QUOTA_EXCEEDED' }) as Error);
    expect(() => {
      quota.refuseWrite('sample');
    }).not.toThrow();
    // Raising it again, up to the maximum, lets tier B write.
    quota.setLimit(MAX_QUOTA_BYTES);
    expect(() => {
      quota.refuseWrite('home');
    }).not.toThrow();
    expect(quotaState(0, 0)).toBe('exceeded');
    expect(quotaState(79, 100)).toBe('ok');
    expect(quotaState(80, 100)).toBe('warning');
  });
});

describe('the reconcile with an object scan', () => {
  it('sets each total to what the scan listed plus what was written while it ran, once, and only for the scan it recorded', () => {
    const { quota } = sqliteStore();
    quota.add('sample', 5000);
    quota.add('gone', 70);
    // An earlier scan that did not reset the counts is never applied.
    expect(quota.reconcile(succeeded('earlier', [['sample', 1]]), NOW, transaction)).toBe(false);
    quota.scanStarted('scan-1');
    quota.add('sample', 30);
    quota.add('home', 9);
    const running = { ...succeeded('scan-1', [['sample', 4000]]), state: 'running' as const };
    expect(quota.reconcile(running, NOW, transaction)).toBe(false);
    expect(quota.reconcile(succeeded('scan-1', [['sample', 4000]]), NOW, transaction)).toBe(true);
    expect(quota.row('sample')).toMatchObject({ bytes: 4030, reconcile_time: NOW });
    // Not listed: only what was written since the scan started.
    expect(quota.row('home')).toMatchObject({ bytes: 9, reconcile_time: NOW });
    expect(quota.row('gone')).toMatchObject({ bytes: 0, reconcile_time: NOW });
    expect(quota.reconcile(succeeded('scan-1', [['sample', 1]]), NOW + 1, transaction)).toBe(false);
    expect(quota.facts()).toMatchObject({ used: 4039, reconciled: NOW });
  });

  it('records a successful scan of a store without namespaces, so the totals count as reconciled', () => {
    const { quota } = sqliteStore();
    expect(quota.facts().reconciled).toBe(0);
    quota.scanStarted('scan-empty');
    expect(quota.reconcile(succeeded('scan-empty', []), NOW, transaction)).toBe(true);
    expect(quota.facts()).toEqual({
      limit: MAX_QUOTA_BYTES,
      used: 0,
      tierBytes: { a: 0, b: 0 },
      namespaces: 0,
      state: 'ok',
      reconciled: NOW,
    });
    // A later scan's start keeps it until that scan reconciles; a namespace's own row never moves it back.
    quota.scanStarted('scan-next');
    quota.add('home', 10);
    expect(quota.facts().reconciled).toBe(NOW);
    expect(quota.reconcile(succeeded('scan-next', [['home', 10]]), NOW + 1000, transaction)).toBe(true);
    expect(quota.facts().reconciled).toBe(NOW + 1000);
  });

  it('keeps the totals of namespaces a scan may have left out once it met as many as it keeps', () => {
    const { quota } = sqliteStore();
    quota.add('zzz-unlisted', 500);
    quota.scanStarted('scan-full');
    const listed = Array.from(
      { length: 64 },
      (_, index) => [`n${String(index).padStart(2, '0')}`, 10] as [string, number],
    );
    expect(quota.reconcile(succeeded('scan-full', listed), NOW, transaction)).toBe(true);
    expect(quota.row('zzz-unlisted')).toMatchObject({ bytes: 500, reconcile_time: 0 });
    expect(quota.row('n00')).toMatchObject({ bytes: 10, reconcile_time: NOW });
  });
});

describe('the owner API', () => {
  function context(): OwnerContext {
    const { store, quota } = sqliteStore();
    return {
      store,
      dropbox: unreachedDropbox(),
      redirectUri: 'https://storage.example.test/api/dropbox/callback',
      flushUsage: vi.fn(),
      buildSha: 'synthetic',
      stateSizeBytes: () => 0,
      ...ownerParts(store, quota),
    };
  }
  const mask = (...paths: string[]) => ({ paths });
  /** A handler's refusal, thrown at once or rejected, as a rejection. */
  const refused = (call: () => Promise<unknown>): Promise<unknown> => Promise.resolve().then(call);

  it('lowers the limit with a mask naming it, and refuses anything else', async () => {
    const owner = context();
    const quota = create(QuotaSchema, { name: 'quota', limitBytes: 200 * 10 ** 9 });
    const answer = await handlers.updateQuota({ quota, updateMask: mask('limit_bytes') } as never, owner);
    expect(toWire(QuotaSchema, answer as never)).toMatchObject({
      name: 'quota',
      limit_bytes: 200 * 10 ** 9,
      max_limit_bytes: MAX_QUOTA_BYTES,
      state: 'ok',
    });
    for (const updateMask of [undefined, mask(), mask('*'), mask('used_bytes'), mask('limit_bytes', 'state')]) {
      await expect(refused(() => handlers.updateQuota({ quota, updateMask } as never, owner))).rejects.toMatchObject({
        reason: 'BAD_REQUEST',
      });
    }
    await expect(
      refused(() =>
        handlers.updateQuota(
          { quota: { ...quota, limitBytes: MAX_QUOTA_BYTES + 1 }, updateMask: mask('limit_bytes') } as never,
          owner,
        ),
      ),
    ).rejects.toMatchObject({ reason: 'BAD_REQUEST' });
    expect(owner.quota.limit()).toBe(200 * 10 ** 9);
  });

  it('sets a namespace tier, and lists the largest namespaces first', async () => {
    const owner = context();
    owner.quota.add('home', 10);
    owner.quota.add('sample', 900);
    const answer = await handlers.updateNamespace(
      {
        namespace: create(NamespaceSchema, { name: 'namespaces/sample', tier: Namespace_Tier.A }),
        updateMask: mask('tier'),
      } as never,
      owner,
    );
    expect(toWire(NamespaceSchema, answer as never)).toMatchObject({
      name: 'namespaces/sample',
      tier: 'a',
      used_bytes: 900,
    });
    for (const [name, tier, updateMask] of [
      ['namespaces/sample', Namespace_Tier.UNSPECIFIED, mask('tier')],
      ['namespaces/Bad', Namespace_Tier.A, mask('tier')],
      ['sample', Namespace_Tier.A, mask('tier')],
      ['namespaces/sample', Namespace_Tier.B, mask()],
    ] as const) {
      await expect(
        refused(() =>
          handlers.updateNamespace({ namespace: create(NamespaceSchema, { name, tier }), updateMask } as never, owner),
        ),
      ).rejects.toMatchObject({ reason: 'BAD_REQUEST' });
    }
    const overview = toWire(
      QuotaSchema,
      ((await handlers.getOverview({ name: 'overview' } as never, owner)) as Overview).quota as Quota,
    ) as { namespaces: { name: string; tier: string }[] };
    expect(overview.namespaces.map((item) => [item.name, item.tier])).toEqual([
      ['namespaces/sample', 'a'],
      ['namespaces/home', 'b'],
    ]);
  });
});
