import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAY, HOUR, rangeSpan } from '@ziyixi/ui-charts';
import type { RequestRecord, UsageBucket } from '@ziyixi/proto/modelrouter/inference/v1/console_wire';
import { namingOf } from './drawings';
import {
  callLegend,
  chosen,
  defaultFilters,
  ended,
  explained,
  isShort,
  readChoice,
  recordGroups,
  requestsAddress,
  shownBuckets,
  speedBars,
  timeOf,
  tokenBars,
  within,
  type Calls,
} from './requests';
import { models, record } from './test/fixtures';
import { addUp } from './usage';

// Noon of a day where this runs: the page's days are the browser's.
const NOW = new Date(2026, 9, 26, 12).getTime();
const iso = (day: number, hour = 0) => new Date(2026, 9, day, hour).toISOString();

const bucket = (time: string, more: UsageBucket = {}): UsageBucket => ({
  ...{ time, app: 'todofy', model: 'claude-opus-5-5', billing_kind: 'api', request_count: 10 },
  ...{ success_count: 7, failure_count: 2, ...more },
});

const calls = (days: readonly UsageBucket[], more: Partial<Calls> = {}): Calls => ({
  ...{ days, speeds: [], filters: defaultFilters(NOW), naming: namingOf(days, models), cut: 'app' as const },
  ...more,
});

describe('the time and the filters', () => {
  it('reads seven whole days at first, and explains a month of a longer time', () => {
    const [from, to] = timeOf(defaultFilters(NOW));
    expect([from, to]).toEqual([Date.parse(iso(20)), Date.parse(iso(27))]);
    expect(isShort([from, to])).toBe(false);
    expect(explained([from, to])).toEqual([from, to]);
    const all = timeOf({ ...defaultFilters(NOW), range: '90d' });
    expect(explained(all)).toEqual([to - 31 * DAY, to]);
    expect(timeOf({ ...defaultFilters(NOW), range: 'nonsense' })).toEqual(rangeSpan('90d', NOW));
  });

  it('reads a day or less by the hour', () => {
    const [from, to] = timeOf({ ...defaultFilters(NOW), range: '24h' });
    expect(to - from).toBe(24 * HOUR);
    expect(isShort([from, to])).toBe(true);
  });

  it('keeps the calls of the chosen caller, model and time, and counts those that ended the chosen way', () => {
    const buckets = [bucket(iso(20)), bucket(iso(21), { app: 'mailsort' }), bucket(iso(19)), bucket(iso(27))];
    const filters = { ...defaultFilters(NOW), app: 'todofy' };
    const shown = within(chosen(buckets, filters), timeOf(filters));
    expect(shown).toEqual([bucket(iso(20))]);
    const counts = addUp(shown);
    expect((['', 'succeeded', 'unsuccessful', 'running'] as const).map((way) => ended(counts, way))).toEqual([
      10, 7, 2, 1,
    ]);
  });
});

describe('the address', () => {
  it('carries what was chosen, and nothing of a page as it begins', () => {
    const { now: _, ...first } = defaultFilters(NOW);
    expect(requestsAddress(first)).toBe('#/requests');
    const choice = { range: '24h', app: 'private-app', model: 'openai/gpt-6.1-sol', state: 'unsuccessful' } as const;
    const address = requestsAddress(choice, 'requests/synthetic');
    expect(address).toMatch(/^#\/requests\/synthetic\?range=24h&app=private-app&model=[^/?]+&state=unsuccessful$/);
    expect(readChoice(address.split('?')[1] ?? '')).toEqual(choice);
  });

  it('is read as far as it says something', () => {
    const { now: _, ...first } = defaultFilters(NOW);
    expect(readChoice('')).toEqual(first);
    expect(readChoice('range=0d&state=synthetic&app=todofy')).toEqual({ ...first, app: 'todofy' });
    expect(readChoice('range=2026-10-26T06_2026-10-26T18').range).toBe('2026-10-26T06_2026-10-26T18');
  });
});

describe('the calls of the chosen time', () => {
  const days = [bucket(iso(25)), bucket(iso(26), { request_count: 4 })];
  const ranged = (range: string, more: Partial<Calls> = {}) =>
    shownBuckets(calls(days, { filters: { ...defaultFilters(NOW), range }, ...more }))?.map(
      ({ request_count: many }) => many,
    );

  it('are known by the day, and of hours only once those are read', () => {
    expect(ranged('7d')).toEqual([10, 4]);
    expect(ranged('2026-10-26_2026-10-26')).toEqual([4]);
    expect(ranged('24h')).toBeUndefined();
    expect(ranged('24h', { hours: [] })).toEqual([]);
    expect(ranged('24h', { hours: [bucket(iso(26, 9), { request_count: 3 })] })).toEqual([3]);
  });
});

describe('the columns', () => {
  const days = [bucket(iso(25)), bucket(iso(26), { app: 'mailsort', success_count: 10, failure_count: 0 })];

  it('are split by caller, by model or by how the calls ended', () => {
    expect(callLegend(calls(days)).map(({ name }) => name)).toEqual(['邮件 › 摘要', '邮件 › 分拣']);
    expect(callLegend(calls(days, { cut: 'model' })).map(({ name }) => name)).toEqual(['Opus 5.5']);
    expect(callLegend(calls(days, { cut: 'state' }))).toEqual([
      { name: '成功', colour: 'ok' },
      { name: '没有成功', colour: 'danger' },
      { name: '还在进行', colour: 'neutral' },
    ]);
  });

  it('have in the legend the parts they are drawn with, also the smallest ones together', () => {
    const old = Array.from({ length: 7 }, (_, index) =>
      bucket(new Date(2026, 8, 1).toISOString(), { model: `old-${String(index)}`, request_count: 1000 - index }),
    );
    const recent = ['new-a', 'new-b'].map((model) => bucket(iso(25), { model }));
    const given = calls([...old, ...recent, bucket(iso(24), { model: 'old-0' })], { cut: 'model' });
    expect(callLegend(given).map(({ name }) => name)).toEqual(['old-0', '其他']);
  });

  it('follow the filter of how they ended', () => {
    const filters = { ...defaultFilters(NOW), state: 'unsuccessful' as const };
    expect(callLegend(calls(days, { filters })).map(({ name }) => name)).toEqual(['邮件 › 摘要']);
    expect(callLegend(calls(days, { filters, cut: 'state' })).map(({ name }) => name)).toEqual(['没有成功']);
  });
});

describe('one line for each record', () => {
  const at = (day: number, hour: number, more: RequestRecord = {}): RequestRecord => ({
    ...record,
    app: 'todofy',
    started_at: iso(day, hour),
    ...more,
  });

  // A day of another year than today's is written with its year.
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stands under its day, whose number counts every call of the day', () => {
    const days = [bucket(iso(25)), bucket(iso(26), { request_count: 3, success_count: 3, failure_count: 0 })];
    const speeds = [{ app: 'todofy', slow_ms: 4000 }];
    const groups = recordGroups(
      [
        at(26, 9, { feature: 'todofy.mail-summary' }),
        at(25, 8, { state: 'failed', generation: { error: { reason: 'MODEL_BUSY' } } }),
      ],
      days,
      calls(days, { speeds }),
    );
    expect(groups.map(({ title, note }) => [title, note])).toEqual([
      ['10/26 周一', '3 次'],
      ['10/25 周日', '10 次'],
    ]);
    expect(groups[0]?.rows[0]).toMatchObject({
      ...{ time: '09:00', state: 'ok', name: '邮件 › 摘要', text: '写一封邮件的摘要', kind: 'Opus 5.5', size: 0.25 },
      ...{ figures: ['1.0 秒', '<$0.01'], href: '#/requests/00000000-0000-4000-8000-000000000001' },
    });
    expect(groups[1]?.rows[0]).toMatchObject({ state: 'danger', text: '模型服务正忙', figures: ['1.0 秒', ''] });
  });

  it('says how many calls it holds, whose one time would say nothing', () => {
    const usage = { billing_kind: 'subscription' };
    const rows = recordGroups(
      [at(26, 9, { call_count: 40, generation: { usage } }), at(26, 8, { batch: true, call_count: 500 })],
      [],
      calls([]),
    ).flatMap((group) => group.rows);
    expect(rows.map(({ text, figures }) => [text, figures])).toEqual([
      ['这一小时 40 次', ['', '订阅']],
      ['一批 500 次', ['', '<$0.01']],
    ]);
  });

  it('says how many of a batch failed, and that an old hour was not counted', () => {
    const failed = { state: 'failed', batch: true, call_count: 100, generation: { error: { reason: 'MODEL_BUSY' } } };
    const hour = { name: 'requests/private-rollup-1793000000000-claude-haiku-5-5-succeeded' };
    const rows = recordGroups(
      [
        at(26, 9, { ...failed, failed_call_count: 1 }),
        at(26, 8, { ...failed, failed_call_count: 100 }),
        at(26, 7, { generation: hour }),
      ],
      [],
      calls([], { speeds: [{ app: 'todofy', slow_ms: 4000 }] }),
    ).flatMap((group) => group.rows);
    expect(rows.map(({ text }) => text)).toEqual([
      '一批 100 次，其中 1 次没有成功，模型服务正忙',
      '一批 100 次，模型服务正忙',
      '这一小时，没记次数',
    ]);
    expect(rows[2]).toMatchObject({ figures: ['', ''] });
    expect(rows[2]?.size).toBeUndefined();
  });

  it('opens over the choice the page stands on', () => {
    const filters = { ...defaultFilters(NOW), app: 'todofy' };
    const [group] = recordGroups([at(26, 9)], [], calls([], { filters }));
    expect(group?.rows[0]?.href).toBe('#/requests/00000000-0000-4000-8000-000000000001?app=todofy');
  });
});

describe('the charts of one call', () => {
  it('compare its time with its caller’s last week, except for a batch', () => {
    expect(speedBars({ ...record, duration_ms: 9000 }, { median_ms: 1100, slow_ms: 4200 })?.label).toBe('用了多久');
    expect(speedBars({ ...record, batch: true }, undefined)).toBeNull();
  });

  it('show tokens only where the service gave them', () => {
    expect(tokenBars(record.generation?.usage)?.label).toBe('用了多少 token');
    expect(tokenBars({ billing_kind: 'api' })).toBeNull();
  });
});
