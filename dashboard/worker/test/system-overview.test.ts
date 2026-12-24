/**
 * 总览's data (src/system-overview.ts, src/system-map.ts): the entries' two weeks from the ticks and, before they were
 * recorded, from the inbox; a rolling day and week from daily counters; the map's parts. Synthetic values.
 */
import { SystemOverviewSchema } from '@ziyixi/proto/dashboard/ui/v1/system_overview_pb';
import { describe, expect, it } from 'vitest';
import type { StatusDoc } from '../src/docs.ts';
import { REGISTRY } from '../src/registry.ts';
import { NO_SLOT, SLOTS_PER_DAY, type EntryDay, type StatusDay } from '../src/status-days.ts';
import { PUBLIC_MAP, isMapPart, joinMap, readings, tracedCounters, type SystemMap } from '../src/system-map.ts';
import { amounts, overviewStart, systemOverview, type ItemRow, type OverviewInput } from '../src/system-overview.ts';
import { expectWire } from './wire-conformance.ts';

const HOUR = 3_600_000;
/** 06:10 UTC: slot 12 of the day. */
const NOW = Date.parse('2026-12-15T06:10:00Z');
const MAIL = { entry: 'mail-hero', counter: 'ingest_today_messages', kind: 'day', unit: '封' } as const;

const status = (counters: Record<string, number>, signals: unknown[] = []) =>
  ({ status: { counters, signals }, status_at: NOW - HOUR }) as unknown as StatusDoc;

/** A day whose counter grew by one in each hour's first half, as its half-past ticks read it: 1 at 00:30, 24 at 23:30. */
const steady = (until = SLOTS_PER_DAY): EntryDay => {
  const values = Array.from({ length: until }, (_, slot) => Math.floor((slot + 1) / 2));
  return {
    slots: 'o'.repeat(until).padEnd(SLOTS_PER_DAY, NO_SLOT),
    reasons: {},
    counts: { ingest_today_messages: values.at(-1) ?? 0 },
    ticks: { ingest_today_messages: values },
  };
};
const day = (name: string, entry: EntryDay, id = 'mail-hero'): StatusDay => ({ day: name, entries: { [id]: entry } });

const input = (overrides: Partial<OverviewInput> = {}): OverviewInput => ({
  now: NOW,
  watched: ['mail-hero', 'home'],
  map: PUBLIC_MAP,
  days: [],
  statuses: {},
  items: [],
  ...overrides,
});
const item = (overrides: Partial<ItemRow>): ItemRow => ({
  app: 'mail-hero',
  code: 'queue_old',
  severity: 'warning',
  active: 0,
  opened_at: NOW - 30 * HOUR,
  last_seen: NOW - 28 * HOUR,
  ...overrides,
});

describe('how much went through', () => {
  it("adds what yesterday counted after this time of day to today's count", () => {
    const days = [day('2026-12-14', steady()), day('2026-12-15', steady(13))];
    const read = amounts({ days, statuses: {}, now: NOW })(MAIL);
    // Today 6 by 06:00, yesterday 24 less the 6 it had by then.
    expect(read).toMatchObject({ unit: '封', last_day: 24, last_week: 30 });
    expect(read?.days).toEqual([
      { day: '2026-12-14', value: 24 },
      { day: '2026-12-15', value: 6 },
    ]);
    expect(read?.hours).toHaveLength(24);
    expect(read?.hours[0]?.starts_at).toBe('2026-12-14T07:00:00.000Z');
    // One in every hour but the running one, which no tick has read yet.
    expect(read?.hours.map((hour) => hour.value)).toEqual([...Array.from({ length: 23 }, () => 1), 0]);
  });

  it('puts what a tick reads into the hour it came in, not the one the tick starts', () => {
    // 20 letters came between 07:35 and 07:54: the tick at 08:00 (slot 16) is the first to read them.
    const values = Array.from({ length: 21 }, (_, slot) => (slot < 16 ? 0 : 20));
    const today = { ...steady(21), counts: { ingest_today_messages: 20 }, ticks: { ingest_today_messages: values } };
    const now = Date.parse('2026-12-15T10:10:00Z');
    const read = amounts({ days: [day('2026-12-15', today)], statuses: {}, now })(MAIL);
    expect(read?.hours.filter((hour) => hour.value > 0)).toEqual([
      { starts_at: '2026-12-15T07:00:00.000Z', value: 20 },
    ]);
  });

  it('keeps what the tick at midnight reads in the new day, whose count has begun again', () => {
    // 3 letters came right after midnight, before that tick read the counter, and 2 more by 00:30.
    const today = { ...steady(2), counts: { ingest_today_messages: 5 }, ticks: { ingest_today_messages: [3, 5] } };
    const days = [day('2026-12-14', steady()), day('2026-12-15', today)];
    const read = amounts({ days, statuses: {}, now: Date.parse('2026-12-15T00:40:00Z') })(MAIL);
    expect(read?.hours.slice(-2)).toEqual([
      { starts_at: '2026-12-14T23:00:00.000Z', value: 1 },
      { starts_at: '2026-12-15T00:00:00.000Z', value: 5 },
    ]);
  });

  it("spreads yesterday's total before it was traced, and says nothing without a count", () => {
    const untraced = { slots: NO_SLOT.repeat(SLOTS_PER_DAY), reasons: {}, counts: { ingest_today_messages: 48 } };
    const read = amounts({
      days: [day('2026-12-14', untraced)],
      statuses: {},
      now: Date.parse('2026-12-15T12:00:00Z'),
    });
    expect(read(MAIL)).toMatchObject({ last_day: 24, hours: [] });
    expect(read({ ...MAIL, counter: 'other_today' })).toBeNull();
  });

  it('reads a rolling count and a gauge as they stand', () => {
    const statuses = { todofy: status({ received_24h: 40 }), tasks: status({ inbox_open: 6 }) };
    const rolled = { ...steady(), counts: { received_24h: 60 }, ticks: { received_24h: [60, null, 35] } };
    const read = amounts({ days: [day('2026-12-14', rolled, 'todofy')], statuses, now: NOW });
    const rolling = read({ entry: 'todofy', counter: 'received_24h', kind: 'rolling', unit: '封' });
    // A day's amount is what the counter read at its last tick, not its highest.
    expect(rolling).toEqual({
      unit: '封',
      last_day: 40,
      last_week: 75,
      days: [{ day: '2026-12-14', value: 35 }],
      hours: [],
    });
    const gauge = read({ entry: 'tasks', counter: 'inbox_open', kind: 'gauge', unit: '件' });
    expect(gauge).toEqual({ unit: '件', last_day: 6, last_week: 6, days: [], hours: [] });
  });
});

describe('how the entries stood', () => {
  const slots = (levels: string, from: number, to: number) =>
    levels.slice((from - overviewStart(NOW)) / (HOUR / 2), (to - overviewStart(NOW)) / (HOUR / 2));

  it('takes the ticks’ letters, and the inbox for the time before them', () => {
    const recorded = { ...steady(13), slots: `${NO_SLOT.repeat(4)}oowooooo-`.padEnd(SLOTS_PER_DAY, NO_SLOT) };
    const view = systemOverview(input({ days: [day('2026-12-15', recorded)], items: [item({})] }));
    const mail = view.entries[0];
    expect(mail?.levels).toHaveLength(14 * SLOTS_PER_DAY + 13);
    expect(slots(mail?.levels ?? '', Date.parse('2026-12-15T00:00:00Z'), NOW)).toBe('oooooowooooo');
    expect(slots(mail?.levels ?? '', NOW - 31 * HOUR - 600_000, NOW - 27 * HOUR - 600_000)).toBe('oowwwwwo');
    expect(mail?.episodes).toEqual([
      {
        code: 'queue_old',
        critical: false,
        opened_at: '2026-12-14T00:10:00.000Z',
        last_at: '2026-12-14T02:10:00.000Z',
      },
    ]);
    // An entry the ticks say nothing of keeps its gap once recording began.
    expect(view.entries[1]?.levels.endsWith(NO_SLOT)).toBe(true);
  });

  it('keeps a critical half hour over a warning, and an open condition without an end', () => {
    const items = [
      item({ app: 'dashboard', code: 'tick_late', severity: 'critical', active: 1, last_seen: NOW }),
      item({ app: 'dashboard', severity: 'warning', last_seen: NOW }),
      item({ app: 'dashboard', severity: 'info', code: 'quiet' }),
    ];
    const home = systemOverview(input({ items })).entries[1];
    expect(home?.levels.endsWith('c')).toBe(true);
    expect(home?.levels).not.toContain('w');
    expect(home?.episodes.map((each) => [each.code, each.last_at === null])).toEqual([
      ['tick_late', true],
      ['queue_old', false],
    ]);
  });
});

describe('the overview', () => {
  it('is a dashboard.ui.v1 SystemOverview with the month’s spend and the last delivery', () => {
    const delivered = { code: 'newsletter_delivery_accepted', since: '2026-12-15T05:00:00Z' };
    const statuses = {
      newsletter: status({}, [delivered]),
      'model-router': status({
        anthropic_estimated_month_usd: 21.5,
        gemini_estimated_month_usd: 30,
        requests_today: 9,
      }),
    };
    const view = systemOverview(input({ statuses, days: [day('2026-12-14', steady())] }));
    expectWire(SystemOverviewSchema, view);
    expect(view.spend).toMatchObject({ usd: 51.5, providers: [{ provider: 'gemini', usd: 30 }, { usd: 21.5 }] });
    expect(view.stops.find((stop) => stop.id === 'newsletter')?.last_at).toBe('2026-12-15T05:00:00Z');
    const into = view.links.find((link) => link.target === 'receive');
    expect(into?.last_day).toBe(view.stops.find((stop) => stop.id === 'receive')?.throughput?.last_day);
    expect(view.links.find((link) => link.source === 'summary')).toMatchObject({ via: null, last_day: null });
    expectWire(SystemOverviewSchema, systemOverview(input()));
  });
});

describe('the map', () => {
  const entries = new Set<unknown>([...REGISTRY.entries.map((entry) => entry.id), 'sample']);
  const part: SystemMap = {
    stops: [{ id: 'sample', title: '样例', entry: 'sample', column: 2, row: 4 }],
    links: [{ source: 'pages', target: 'sample', via: 4 }],
    base: [],
  };

  it('names only registered entries and its own stops', () => {
    expect(isMapPart({ stops: [], links: [], base: [] }, entries)).toBe(true);
    const ids = new Set([...PUBLIC_MAP.stops, ...PUBLIC_MAP.base].map((stop) => stop.id));
    expect(PUBLIC_MAP.links.every((link) => ids.has(link.source) && ids.has(link.target))).toBe(true);
    const named = [...PUBLIC_MAP.stops, ...PUBLIC_MAP.base].flatMap((stop) => stop.entry ?? []);
    expect(named.filter((entry) => !entries.has(entry))).toEqual([]);
    expect(readings(PUBLIC_MAP).filter((reading) => !entries.has(reading.entry))).toEqual([]);
  });

  it('takes a private part, column by column, and traces its counters', () => {
    expect(isMapPart(part, entries)).toBe(true);
    expect(joinMap(part).stops.map((stop) => stop.id)).toContain('sample');
    expect(joinMap(undefined)).toBe(PUBLIC_MAP);
    expect(tracedCounters(PUBLIC_MAP).watch).toEqual(new Set(['fetches_today']));
    expect(tracedCounters(PUBLIC_MAP).tasks).toBeUndefined();
  });

  it('gives every stop a place of its own, moving a private row that a public app has taken', () => {
    const places = (map: SystemMap) => map.stops.map(({ column, row }) => `${String(column)}/${String(row)}`);
    expect(new Set(places(PUBLIC_MAP)).size).toBe(PUBLIC_MAP.stops.length);
    const own = (id: string, column: number, row: number) => ({ id, title: '样例', entry: 'sample', column, row });
    const joined = joinMap({
      stops: [own('free', 2, 4), own('taken', 0, 5), own('beside', 1, 5), own('under', 0, 6)],
      links: [
        { source: 'pages', target: 'free', via: 4 },
        { source: 'taken', target: 'beside', via: 5 },
      ],
      base: [],
    });
    const rows = Object.fromEntries(joined.stops.map((stop) => [stop.id, stop.row]));
    expect(rows).toMatchObject({ accounts: 5, free: 4, taken: 6, beside: 6, under: 7 });
    expect(joined.links.slice(-2).map((link) => link.via)).toEqual([4, 6]);
    expect(new Set(places(joined)).size).toBe(joined.stops.length);
  });

  it.each([
    ['an entry nobody registered', { ...part, stops: [{ ...part.stops[0], entry: 'nobody' }] }],
    ['a stop the public part has', { ...part, stops: [{ ...part.stops[0], id: 'watch' }] }],
    ['a link to no stop', { ...part, links: [{ source: 'pages', target: 'nowhere' }] }],
    ['a column off the map', { ...part, stops: [{ ...part.stops[0], column: 4 }] }],
    ['a field it does not know', { ...part, note: 'x' }],
    ['no link at all', { ...part, stops: [{ ...part.stops[0], row: 0.5 }], links: [null] }],
  ])('refuses %s', (_, value) => {
    expect(isMapPart(value, entries)).toBe(false);
  });
});
