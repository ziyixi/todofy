/** Native Watch transitions become reports in linked work; no browsing content or real services are used. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EVENT_NAMES, WORK_EVENT_NAME } from '../src/server.ts';
import { WorkWatchSource, WATCH_POLL_INTERVAL_MS, WATCH_SOURCE_NAME } from '../src/watch-events.ts';
import { WorkStore, type WorkAttention } from '../src/work-store.ts';
import type { WorkCreateInput } from '../src/work-model.ts';
import type { WatchToolEnv } from '../src/watch.ts';
import { SHED_CHECK_SPACING_MS } from '../src/guard.ts';
import { createTestWorkStorage, uuid } from './harness.ts';

const AT = '2026-10-22T12:00:00Z';
const WATCH = 'watches/synthetic';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(AT);
});
afterEach(() => {
  vi.useRealTimers();
});

function advance() {
  vi.setSystemTime(Date.now() + WATCH_POLL_INTERVAL_MS);
}
function event(sequence: number, kind = 'evidence_changed', watch = WATCH) {
  return {
    sequence: String(sequence),
    kind,
    watch,
    ...(kind === 'evidence_changed'
      ? {
          before_snapshot: `${watch}/snapshots/${String(sequence - 1).padStart(16, '0')}`,
          after_snapshot: `${watch}/snapshots/${String(sequence).padStart(16, '0')}`,
        }
      : {}),
    create_time: AT,
  };
}
function expired() {
  return Response.json(
    {
      error: {
        code: 400,
        status: 'OUT_OF_RANGE',
        message: 'Synthetic event cursor expired',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'CURSOR_EXPIRED',
            domain: 'watch.ziyixi.science',
          },
        ],
      },
    },
    { status: 400 },
  );
}

function fixture(read: (query: URLSearchParams) => Record<string, unknown> | Response) {
  const storage = createTestWorkStorage();
  storage.sql.exec(
    'CREATE TABLE event_sources (name TEXT PRIMARY KEY,state TEXT NOT NULL,checked_at INTEGER NOT NULL,error_code TEXT)',
  );
  const attention: WorkAttention[] = [];
  const store = new WorkStore(storage, (notification) => attention.push(notification));
  const calls: { path: string; baseline: boolean; cursor: string }[] = [];
  const env: WatchToolEnv = {
    WATCH: {
      fetch(request: Request) {
        const url = new URL(request.url);
        expect(request.method).toBe('GET');
        expect(url.pathname).toBe('/api/v1/watchEvents:poll');
        expect(url.searchParams.get('page_size')).toBe('100');
        expect(url.searchParams.has('filter')).toBe(false);
        calls.push({
          path: url.pathname,
          baseline: url.searchParams.get('baseline') === 'true',
          cursor: url.searchParams.get('cursor') ?? '',
        });
        const result = read(url.searchParams);
        return Promise.resolve(result instanceof Response ? result : Response.json(result));
      },
    } as unknown as Fetcher,
  };
  const source = new WorkWatchSource(storage, store, env);
  const create = (id: number, fields: Partial<WorkCreateInput> = {}) =>
    store.create({
      request_id: uuid(id),
      title: `Synthetic watch work ${String(id)}`,
      goal: 'Review a synthetic release',
      scope: 'Synthetic Watch only',
      completion_criteria: 'Review source evidence before deciding the result',
      next_action: 'Review the next confirmed change',
      links: [{ type: 'watch', ref: WATCH }],
      ...fields,
    }).work;
  const cursor = () =>
    storage.sql
      .exec<{ state: string; error_code: string | null }>(
        'SELECT state,error_code FROM event_sources WHERE name=?',
        WATCH_SOURCE_NAME,
      )
      .toArray()[0];
  return { source, store, storage, env, attention, calls, create, cursor };
}

it('skips history at the native baseline and polls only while open work has Watch links', async () => {
  const f = fixture((query) => (query.get('baseline') === 'true' ? { cursor: 'head-40' } : { cursor: 'head-40' }));
  await f.source.refresh();
  expect(f.calls).toEqual([]);
  const work = f.create(1);
  await f.source.refresh();
  expect(f.calls.map((call) => call.baseline)).toEqual([true]);
  expect(f.cursor()?.state).toBe('head-40');
  expect(f.store.get({ work_id: work.id }).pending_reports).toEqual([]);
  await f.source.refresh();
  expect(f.calls).toHaveLength(1);
  advance();
  await f.source.refresh();
  expect(f.calls.at(-1)).toMatchObject({ baseline: false, cursor: 'head-40' });
  expect(f.attention).toEqual([]);
  f.store.checkpoint({
    work_id: work.id,
    request_id: uuid(2),
    etag: work.etag,
    changes: { state: 'done', result: 'The synthetic goal was reviewed.' },
  });
  advance();
  await f.source.refresh();
  expect(f.calls).toHaveLength(2);
});

it("reads at the shed's spacing when the Alarm asks for it, and follows a full page a second later at either spacing", async () => {
  let more = true;
  const f = fixture((query) =>
    query.get('baseline') === 'true'
      ? { cursor: 'head-40' }
      : { cursor: `head-${String(40 + f.calls.length)}`, has_more: more },
  );
  f.create(1);
  await f.source.refresh(SHED_CHECK_SPACING_MS);
  expect(f.calls.map((call) => call.baseline)).toEqual([true]);
  // The Alarm's reads wait for the shed's spacing; a Work tool's refresh keeps the minute's.
  vi.setSystemTime(Date.now() + SHED_CHECK_SPACING_MS - 1000);
  await f.source.refresh(SHED_CHECK_SPACING_MS);
  expect(f.calls).toHaveLength(1);
  vi.setSystemTime(Date.now() + 1000);
  await f.source.refresh(SHED_CHECK_SPACING_MS);
  expect(f.calls).toHaveLength(2);
  // That page was full: the next one is due a second later, not a shed's spacing later.
  more = false;
  vi.setSystemTime(Date.now() + 999);
  await f.source.refresh(SHED_CHECK_SPACING_MS);
  expect(f.calls).toHaveLength(2);
  vi.setSystemTime(Date.now() + 1);
  await f.source.refresh(SHED_CHECK_SPACING_MS);
  expect(f.calls).toHaveLength(3);
  // Caught up: a shed's spacing again, and the minute's for a refresh at the normal spacing.
  vi.setSystemTime(Date.now() + WATCH_POLL_INTERVAL_MS);
  await f.source.refresh(SHED_CHECK_SPACING_MS);
  expect(f.calls).toHaveLength(3);
  await f.source.refresh();
  expect(f.calls).toHaveLength(4);
});

it('reads on to the end of the feed for a Work tool, and says so when its bound comes first', async () => {
  // Every Watch together has `head` events; only the one before the last is about the linked Watch.
  let head = 350;
  const f = fixture((query) => {
    if (query.get('baseline') === 'true') return { cursor: '0' };
    const after = Number(query.get('cursor'));
    const last = Math.min(after + 100, head);
    return {
      cursor: String(last),
      has_more: last < head,
      events: Array.from({ length: last - after }, (_, index) => {
        const sequence = after + index + 1;
        return event(sequence, 'evidence_changed', sequence === head - 1 ? WATCH : 'watches/unlinked');
      }),
    };
  });
  const work = f.create(8);
  await f.source.refresh();
  advance();
  // One call answers with the change, though it waited behind three full pages.
  await f.source.refresh();
  expect(f.cursor()).toEqual({ state: '350', error_code: null });
  expect(f.store.get({ work_id: work.id }).pending_reports.map((report) => report.report_id)).toEqual(['watch:349']);
  expect(f.source.status()).not.toHaveProperty('caught_up');
  // The Alarm still reads one page at a time, and a feed longer than a call's six pages is not taken for the end.
  head = 1200;
  advance();
  const calls = f.calls.length;
  await f.source.refresh(WATCH_POLL_INTERVAL_MS);
  expect(f.calls).toHaveLength(calls + 1);
  expect(f.source.status()).toMatchObject({ error_code: null, caught_up: false });
  vi.setSystemTime(Date.now() + 1000);
  await f.source.refresh();
  expect(f.calls).toHaveLength(calls + 7);
  expect(f.source.status()).toMatchObject({ error_code: null, caught_up: false });
  expect(f.store.get({ work_id: work.id }).pending_reports).toHaveLength(1);
  vi.setSystemTime(Date.now() + 1000);
  await f.source.refresh();
  expect(f.source.status()).not.toHaveProperty('caught_up');
  expect(f.store.get({ work_id: work.id }).pending_reports.map((report) => report.report_id)).toEqual([
    'watch:349',
    'watch:1199',
  ]);
});

it('routes captured evidence changes only to linked open work and leaves a kind it does not know', async () => {
  const f = fixture((query) =>
    query.get('baseline') === 'true'
      ? { cursor: '40' }
      : {
          cursor: '43',
          events: [event(41), event(42, 'evidence_changed', 'watches/unlinked'), event(43, 'synthetic_newer_kind')],
        },
  );
  const active = f.create(10, { links: [{ type: 'watch', ref: WATCH, owned: true }] });
  const waiting = f.create(11, {
    state: 'waiting',
    waiting_for: 'A synthetic release',
    links: [{ type: 'watch', ref: WATCH }],
  });
  const done = f.create(12, { state: 'done', result: 'Already reviewed.' });
  const cancelled = f.create(13, { state: 'cancelled', result: 'Owner stopped this synthetic work.' });
  const unrelated = f.create(14, { links: [] });
  await f.source.refresh();
  advance();
  await f.source.refresh();
  expect(f.attention.map((item) => item.work_id)).toEqual([active.id, waiting.id]);
  for (const work of [active, waiting]) {
    const read = f.store.get({ work_id: work.id });
    expect(read.pending_reports).toHaveLength(1);
    expect(read.pending_reports[0]).toMatchObject({
      report_id: 'watch:41',
      kind: 'progress',
      source: { type: 'watch', ref: WATCH },
      evidence_ref: `${WATCH}/snapshots/0000000000000041`,
    });
    expect(read.pending_reports[0]?.summary).toContain('captured changed page evidence');
    expect(read.pending_reports[0]?.summary).toContain(`Before snapshot: ${WATCH}/snapshots/0000000000000040`);
    expect(read.pending_reports[0]?.summary).toContain(`After snapshot: ${WATCH}/snapshots/0000000000000041`);
    expect(read.work.state).toBe(work.state);
  }
  for (const work of [done, cancelled, unrelated])
    expect(f.store.get({ work_id: work.id }).pending_reports).toEqual([]);
  // The source reads the metadata feed regardless of NONE; no Tasks call or second Watch subscription is used.
  expect(f.calls.every((call) => call.path === '/api/v1/watchEvents:poll')).toBe(true);
  expect(EVENT_NAMES.filter((name) => name === WORK_EVENT_NAME || name.includes('watch'))).toEqual([WORK_EVENT_NAME]);
  expect(JSON.stringify(f.attention)).not.toContain('snapshots');
});

it('reuses stable report IDs when a restart rereads a page before its cursor update was saved', async () => {
  const f = fixture((query) =>
    query.get('baseline') === 'true' ? { cursor: '40' } : { cursor: '41', events: [event(41)] },
  );
  const work = f.create(20);
  await f.source.refresh();
  advance();
  await f.source.refresh();
  const first = f.store.get({ work_id: work.id });
  f.storage.sql.exec('UPDATE event_sources SET state=? WHERE name=?', '40', WATCH_SOURCE_NAME);
  const restarted = new WorkWatchSource(f.storage, new WorkStore(f.storage, (item) => f.attention.push(item)), f.env);
  advance();
  await restarted.refresh();
  const reread = f.store.get({ work_id: work.id });
  expect(reread.pending_reports).toHaveLength(1);
  expect(reread.work.last_report_seq).toBe(first.work.last_report_seq);
  expect(f.attention).toHaveLength(1);
  expect(f.cursor()?.state).toBe('41');
  expect(f.calls.filter((call) => call.baseline)).toHaveLength(1);
});

it('records broken and auto-paused Watch transitions as blocked reports without finishing the work', async () => {
  const f = fixture((query) =>
    query.get('baseline') === 'true'
      ? { cursor: '40' }
      : { cursor: '42', events: [event(41, 'watch_broken'), event(42, 'watch_paused')] },
  );
  const work = f.create(30);
  await f.source.refresh();
  advance();
  await f.source.refresh();
  const read = f.store.get({ work_id: work.id });
  expect(read.pending_reports.map((report) => [report.report_id, report.kind, report.evidence_ref])).toEqual([
    ['watch:41', 'blocked', ''],
    ['watch:42', 'blocked', ''],
  ]);
  expect(read.pending_reports[0]?.summary).toContain('failing');
  expect(read.pending_reports[1]?.summary).toContain('paused');
  expect(read.work.state).toBe('active');
  expect(f.attention).toHaveLength(2);
});

it('takes a new baseline after an expired cursor and tells each open Watch work about the gap', async () => {
  let generation = 0;
  let expire = true;
  const f = fixture((query) =>
    query.get('baseline') === 'true'
      ? { cursor: `head-${String(++generation)}` }
      : expire
        ? expired()
        : { cursor: query.get('cursor') ?? '' },
  );
  const active = f.create(40, {
    links: [
      { type: 'watch', ref: WATCH },
      { type: 'watch', ref: 'watches/zz-second' },
    ],
  });
  const waiting = f.create(41, { state: 'waiting', waiting_for: 'A synthetic release' });
  const done = f.create(42, { state: 'done', result: 'Already reviewed.' });
  await f.source.refresh();
  expect(f.cursor()?.state).toBe('head-1');
  advance();
  await f.source.refresh();
  expect(f.calls.map((call) => call.baseline)).toEqual([true, false, true]);
  expect(f.cursor()).toEqual({ state: 'head-2', error_code: null });
  expect(f.source.status().error_code).toBeNull();
  for (const work of [active, waiting]) {
    const reports = f.store.get({ work_id: work.id }).pending_reports;
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ kind: 'blocked', source: { type: 'watch', ref: WATCH }, evidence_ref: '' });
    expect(reports[0]?.report_id).toMatch(/^watch-gap:[0-9a-f]{32}$/);
    expect(reports[0]?.summary).toContain('watch_changes');
    expect(reports[0]?.report_id).toBe(f.store.get({ work_id: active.id }).pending_reports[0]?.report_id);
  }
  expect(f.store.get({ work_id: done.id }).pending_reports).toEqual([]);
  expect(f.attention.map((item) => item.work_id).sort()).toEqual([active.id, waiting.id].sort());
  expire = false;
  advance();
  await f.source.refresh();
  expect(f.calls.at(-1)).toMatchObject({ baseline: false, cursor: 'head-2' });
  expect(f.attention).toHaveLength(2);
});

it('retries a gap whose new baseline failed without repeating or conflicting with its reports', async () => {
  let baselines = 0;
  const f = fixture((query) =>
    query.get('baseline') !== 'true'
      ? expired()
      : ++baselines === 2
        ? Response.json(
            { error: { code: 503, status: 'UNAVAILABLE', message: 'Synthetic source outage' } },
            { status: 503 },
          )
        : { cursor: `head-${String(baselines)}` },
  );
  const work = f.create(45, {
    links: [
      { type: 'watch', ref: WATCH },
      { type: 'watch', ref: 'watches/zz-second' },
    ],
  });
  await f.source.refresh();
  advance();
  await f.source.refresh();
  expect(f.source.status().error_code).toBe('watch_source_unavailable');
  expect(f.cursor()?.state).toBe('head-1');
  // The Work's links change before the retry, so the same report would now name another source.
  const current = f.store.get({ work_id: work.id }).work;
  f.store.checkpoint({
    work_id: work.id,
    request_id: uuid(46),
    etag: current.etag,
    changes: { links: [{ type: 'watch', ref: 'watches/zz-second' }] },
  });
  advance();
  await f.source.refresh();
  expect(f.cursor()).toEqual({ state: 'head-3', error_code: null });
  expect(f.store.get({ work_id: work.id }).pending_reports).toHaveLength(1);
  expect(f.attention).toHaveLength(1);
});

it('makes first-baseline failures visible and throttles retries before establishing a later baseline', async () => {
  let fail = true;
  const f = fixture(() =>
    fail
      ? Response.json(
          { error: { code: 503, status: 'UNAVAILABLE', message: 'Synthetic source outage' } },
          { status: 503 },
        )
      : { cursor: 'recovered-40' },
  );
  const work = f.create(50);
  await f.source.refresh();
  expect(f.source.status()).toMatchObject({ error_code: 'watch_source_unavailable', checked_at: Date.now() });
  expect(f.cursor()?.state).toBe('');
  await f.source.refresh();
  expect(f.calls).toHaveLength(1);
  fail = false;
  advance();
  await f.source.refresh();
  expect(f.calls.map((call) => call.baseline)).toEqual([true, true]);
  expect(f.source.status().error_code).toBeNull();
  expect(f.cursor()?.state).toBe('recovered-40');
  expect(f.store.get({ work_id: work.id }).pending_reports).toEqual([]);
});

it('rebases when new Watch work starts after the old work closed, and keeps the cursor while work is open', async () => {
  let generation = 0;
  const f = fixture((query) =>
    query.get('baseline') === 'true'
      ? { cursor: `head-${String(++generation)}` }
      : { cursor: query.get('cursor') ?? '' },
  );
  const old = f.create(60);
  await f.source.initialize();
  expect(f.cursor()?.state).toBe('head-1');
  f.store.checkpoint({
    work_id: old.id,
    etag: old.etag,
    request_id: uuid(61),
    changes: { state: 'done', result: 'The previous synthetic monitoring work is finished.' },
  });
  expect(f.source.hasLinks()).toBe(false);
  await f.source.initialize();
  expect(f.cursor()?.state).toBe('head-2');
  const current = f.create(62);
  await f.source.initialize();
  expect(f.cursor()?.state).toBe('head-2');
  expect(generation).toBe(2);
  expect(f.calls.map((call) => call.baseline)).toEqual([true, true]);
  expect(f.store.get({ work_id: current.id }).pending_reports).toEqual([]);
  expect(f.attention).toEqual([]);
});

function rejected() {
  return Response.json(
    {
      error: {
        code: 400,
        status: 'INVALID_ARGUMENT',
        message: 'Synthetic cursor ahead of the source',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'BAD_REQUEST',
            domain: 'watch.ziyixi.science',
          },
        ],
      },
    },
    { status: 400 },
  );
}

it('replays a restored cursor once, with the report IDs the store already holds, and clears its mark', async () => {
  const f = fixture((query) =>
    query.get('baseline') === 'true' ? { cursor: '40' } : { cursor: '42', events: [event(41), event(42)] },
  );
  const work = f.create(70);
  await f.source.refresh();
  advance();
  await f.source.refresh();
  expect(f.store.get({ work_id: work.id }).pending_reports.map((report) => report.report_id)).toEqual([
    'watch:41',
    'watch:42',
  ]);
  // The backup was made at cursor 40 with report 41 already in it; the restore marks the source (restore.ts).
  f.storage.sql.exec("DELETE FROM work_entries WHERE report_id='watch:42'");
  f.storage.sql.exec(
    "UPDATE event_sources SET state='40', checked_at=0, error_code='restored' WHERE name=?",
    WATCH_SOURCE_NAME,
  );
  await f.source.refresh();
  expect(f.calls.at(-1)).toMatchObject({ baseline: false, cursor: '40' });
  expect(f.store.get({ work_id: work.id }).pending_reports.map((report) => report.report_id)).toEqual([
    'watch:41',
    'watch:42',
  ]);
  expect(f.cursor()).toEqual({ state: '42', error_code: null });
  expect(f.calls.filter((call) => call.baseline)).toHaveLength(1);
});

it('treats a restored cursor that Watch refuses as a gap, keeps the mark while Watch is down, and leaves other refusals alone', async () => {
  let answer: 'refuse' | 'down' | 'ok' = 'down';
  let generation = 0;
  const f = fixture((query) =>
    query.get('baseline') === 'true'
      ? { cursor: `head-${String(++generation)}` }
      : answer === 'refuse'
        ? rejected()
        : answer === 'down'
          ? Response.json(
              { error: { code: 503, status: 'UNAVAILABLE', message: 'Synthetic source outage' } },
              { status: 503 },
            )
          : { cursor: query.get('cursor') ?? '' },
  );
  const work = f.create(80);
  await f.source.initialize();
  // A cursor Watch refuses outside a restore stays a visible source error, without a gap report.
  answer = 'refuse';
  advance();
  await f.source.refresh();
  expect(f.cursor()).toEqual({ state: 'head-1', error_code: 'watch_source_unavailable' });
  expect(f.store.get({ work_id: work.id }).pending_reports).toEqual([]);
  // A restored one: Watch down first, then refusing it (Watch was restored behind the backup).
  f.storage.sql.exec("UPDATE event_sources SET checked_at=0, error_code='restored' WHERE name=?", WATCH_SOURCE_NAME);
  answer = 'down';
  await f.source.refresh();
  expect(f.cursor()).toEqual({ state: 'head-1', error_code: 'restored' });
  answer = 'refuse';
  advance();
  await f.source.refresh();
  expect(f.cursor()).toEqual({ state: 'head-2', error_code: null });
  const reports = f.store.get({ work_id: work.id }).pending_reports;
  expect(reports).toHaveLength(1);
  expect(reports[0]).toMatchObject({ kind: 'blocked', source: { type: 'watch', ref: WATCH } });
  expect(reports[0]?.summary).toContain('Watch was restored');
  answer = 'ok';
  advance();
  await f.source.refresh();
  expect(f.calls.at(-1)).toMatchObject({ baseline: false, cursor: 'head-2' });
  expect(f.attention).toHaveLength(1);
});
