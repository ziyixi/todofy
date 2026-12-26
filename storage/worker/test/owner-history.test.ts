/**
 * The console's history over the owner API: the overview's days, copies and fixed machine keys, one namespace's own days,
 * and what copies.ts says of each second copy's drill. Synthetic data only.
 */
import { NamespaceDaySchema } from '@ziyixi/proto/storage/ui/v1/history_pb';
import { OverviewSchema, type Overview } from '@ziyixi/proto/storage/ui/v1/overview_pb';
import type { ListNamespaceDaysResponse } from '@ziyixi/proto/storage/ui/v1/storage_ui_service_pb';
import { toWire } from '@ziyixi/proto/wire-json';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFacts, type CopySources } from '../src/copies.ts';
import type { DrillResult } from '../src/drill.ts';
import { FIXED_NAMESPACES } from '../src/fixed-clients.ts';
import { handlers, type OwnerContext } from '../src/owner.ts';
import { Quota } from '../src/quota.ts';
import { DAY_MS, Usage } from '../src/usage.ts';
import { WriteDays } from '../src/write-days.ts';
import { ownerParts, sqliteSql, sqliteStore, unreachedDropbox } from './sqlite.ts';

const NOW = Date.parse('2026-11-03T12:00:00Z');
const BACKUP = 'backups/2026-11-01T040500Z/';

function fixture() {
  const { store } = sqliteStore();
  const quota = new Quota(sqliteSql(store), store);
  const writes = new WriteDays(sqliteSql(store), store, FIXED_NAMESPACES);
  const context: OwnerContext = {
    store,
    dropbox: unreachedDropbox(),
    redirectUri: 'https://storage.example.test/api/dropbox/callback',
    flushUsage: vi.fn(),
    buildSha: 'synthetic',
    stateSizeBytes: () => 0,
    ...ownerParts(store, quota),
    writes,
    copies: () => copyFacts(sources()),
  };
  return { store, quota, writes, context };
}

function result(value: Partial<DrillResult>): DrillResult {
  return {
    at: NOW - DAY_MS,
    ok: true,
    reason: null,
    ok_at: NOW - DAY_MS,
    ok_backup: BACKUP,
    backup: BACKUP,
    tables: 4,
    rows: 120,
    parts: 6,
    bytes: 9000,
    duration_ms: 1500,
    ...value,
  };
}

function sources(apps: Record<string, DrillResult> = { tasks: result({}) }): CopySources {
  return {
    callers: new Map([
      ['tasks', 'tasks-copies'],
      ['private-backup', 'private-backup-copies'],
      ['links', 'links-copies'],
    ]),
    drills: { since: NOW - 40 * DAY_MS, job: null, apps },
    code: { since: NOW - 40 * DAY_MS, at: NOW, drill: NOW - 2 * DAY_MS },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the overview's history", () => {
  it('answers 28 days by day and namespace, the first counted day and each copy', async () => {
    const { quota, writes, context } = fixture();
    quota.add('tasks-copies', 5000);
    quota.keepDay(NOW);
    writes.wrote('tasks-copies', 2, 700, NOW - 28 * DAY_MS);
    writes.wrote('tasks-copies', 2, 700, NOW - 27 * DAY_MS);
    writes.wrote('tasks-copies', 3, 900, NOW - 60_000);
    writes.failed('links-copies', NOW);
    const overview = (await handlers.getOverview({ name: 'overview' } as never, context)) as Overview;
    expect(overview.days.map((day) => toWire(NamespaceDaySchema, day))).toEqual([
      {
        name: 'namespaces/tasks-copies/days/2026-10-07',
        object_count: 2,
        written_bytes: 700,
        last_write_time: '2026-10-07T12:00:00Z',
      },
      { name: 'namespaces/links-copies/days/2026-11-03', object_count: 0, written_bytes: 0, failure_count: 1 },
      {
        name: 'namespaces/tasks-copies/days/2026-11-03',
        start_bytes: 5000,
        object_count: 3,
        written_bytes: 900,
        last_write_time: '2026-11-03T11:59:00Z',
      },
    ]);
    const wire = toWire(OverviewSchema, overview) as Record<string, unknown>;
    expect(wire.first_counted_day).toBe('2026-10-06');
    expect(wire.copies).toEqual([
      expect.objectContaining({ app: 'code-backup', drill_state: 'passed' }),
      expect.objectContaining({ app: 'links', drill_state: 'waiting' }),
      { app: 'private-backup', namespace: 'private-backup-copies', drill_state: 'elsewhere' },
      {
        app: 'tasks',
        namespace: 'tasks-copies',
        drill_state: 'passed',
        drill_time: '2026-11-02T12:00:00Z',
        last_pass_time: '2026-11-02T12:00:00Z',
        proven_backup: BACKUP,
        table_count: 4,
        row_count: 120,
        file_count: 6,
        checked_bytes: 9000,
      },
    ]);
  });

  it("shows a fixed machine key's requests and failures, which no row of clients names", async () => {
    const { store, context } = fixture();
    const usage = new Usage();
    usage.succeeded('vps-backup', 'batch_create', { objects: 2, uploadBytes: 64 }, NOW);
    usage.failed('code-backup', 'batch_create', new Error('synthetic'), NOW);
    usage.succeeded('no-longer-known', 'put', { objects: 1, uploadBytes: 1 }, NOW);
    usage.flush(store, (write) => {
      write();
    });
    const overview = toWire(
      OverviewSchema,
      (await handlers.getOverview({ name: 'overview' } as never, context)) as Overview,
    ) as { usage: unknown[]; recent_failures: unknown[] };
    expect(overview.usage).toEqual([
      expect.objectContaining({ client: 'clients/code-backup', namespace: 'code-copies', outcome: 'failed' }),
      expect.objectContaining({ client: 'clients/vps-backup', namespace: 'vps-copies', object_count: 2 }),
    ]);
    expect(overview.recent_failures).toEqual([
      expect.objectContaining({ client: 'clients/code-backup', namespace: 'code-copies', reason: 'INTERNAL' }),
    ]);
  });
});

describe("one namespace's days", () => {
  it('lists them newest first within the page, and refuses another parent or a page token', async () => {
    const { writes, context } = fixture();
    for (let day = 0; day < 5; day++) writes.wrote('tasks-copies', 1, 10 + day, NOW - day * DAY_MS);
    writes.wrote('links-copies', 1, 1, NOW);
    const list = async (input: object) =>
      (await handlers.listNamespaceDays(
        { parent: 'namespaces/tasks-copies', pageSize: 0, pageToken: '', ...input } as never,
        context,
      )) as ListNamespaceDaysResponse;
    const all = await list({});
    expect(all.namespaceDays.map((day) => day.name.slice(-10))).toEqual([
      '2026-11-03',
      '2026-11-02',
      '2026-11-01',
      '2026-10-31',
      '2026-10-30',
    ]);
    expect(all.nextPageToken).toBe('');
    expect((await list({ pageSize: 2 })).namespaceDays.map((day) => Number(day.writtenBytes))).toEqual([10, 11]);
    for (const input of [
      { parent: 'clients/x' },
      { parent: 'namespaces/Bad Name' },
      { pageToken: 'x' },
      { pageSize: -1 },
    ])
      await expect((async () => list(input))()).rejects.toMatchObject({ reason: 'BAD_REQUEST' });
  });
});

describe("each copy's drill", () => {
  const states = (value: CopySources) => copyFacts(value).map((copy) => [copy.app, copy.drill]);

  it('reads a failed drill, one that could not run after a pass, and one that never ran', () => {
    const facts = copyFacts(
      sources({
        tasks: result({ ok: false, reason: 'provider_error' }),
        links: result({ ok: false, reason: 'rows_mismatch', ok_at: null, ok_backup: null }),
      }),
    );
    expect(facts.find((copy) => copy.app === 'tasks')).toMatchObject({ drill: 'passed', passTime: NOW - DAY_MS });
    expect(facts.find((copy) => copy.app === 'links')).toMatchObject({
      drill: 'failed',
      passTime: 0,
      proven: '',
      reason: 'rows_mismatch',
    });
    expect(states(sources({ tasks: result({ ok: false, reason: 'scratch_error', ok_at: null }) }))).toContainEqual([
      'tasks',
      'waiting',
    ]);
  });

  it("puts Storage's own backup last and leaves a fixed key's copy out when the deployment has no key", () => {
    const own = { since: 0, running: null, last: null, last_passed_at: null };
    expect(states({ callers: new Map(), drills: null, vps: null, own })).toEqual([
      ['vps', 'waiting'],
      ['storage', 'waiting'],
    ]);
    const passed = {
      ...own,
      last: { finished_at: NOW, code: null, rows: 9 },
      last_passed_at: NOW,
      passed_backup: BACKUP,
    };
    expect(copyFacts({ callers: new Map(), drills: null, own: passed as never })).toEqual([
      expect.objectContaining({ app: 'storage', namespace: '', drill: 'passed', proven: BACKUP, rows: 9 }),
    ]);
  });
});
