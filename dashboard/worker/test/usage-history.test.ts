/**
 * Home's usage history (src/usage-history.ts, docs/design.md §20) on HomeState's real schema in node:sqlite: a day
 * written when a later day's read replaces its last read (unknown when that read came early), a period's total turned
 * into the day's growth, the retention, the baseline with fewer and with four weeks, the anomaly explained and
 * unexplained (and still explained once the window is gone), the windows' bounds, count and end, the exhaustion
 * forecast's arithmetic on known answers, the brief's headline and the line an item names. Every value is synthetic.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  ANOMALY_FACTOR,
  HISTORY_DAYS,
  WINDOW_KEEP_DAYS,
  WINDOW_MAX_DAYS,
  WINDOWS_OPEN_MAX,
  type QuotaRow,
} from '../src/api-types.ts';
import { NO_USAGE, type UsageDoc } from '../src/docs.ts';
import { REGISTRY } from '../src/registry.ts';
import {
  ALL_LINES,
  anomalyOf,
  baselineDays,
  baselineOf,
  consumersOf,
  dayOffset,
  daysUntilOut,
  expectedIn,
  forecastOf,
  forecastsView,
  headlineOf,
  HISTORY_LINES,
  isHigh,
  lineOfItem,
  periodOf,
  UsageStore,
  windowStartOf,
  windowValid,
  WINDOWS_KEPT,
  type Forecast,
  type WindowRecord,
} from '../src/usage-history.ts';
import { closeStores, homeStore } from './backup-fixture.ts';

afterEach(closeStores);

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** A Tuesday, 23:30 UTC: the day's last half-hourly read. */
const D = '2026-12-01';
const LAST_READ = Date.parse(`${D}T23:30:00Z`);

const MAIL = REGISTRY.workers.find((worker) => worker.entry === 'mail-hero')?.script ?? '';
const TODOFY = REGISTRY.workers.filter((worker) => worker.entry === 'todofy').map((worker) => worker.script);

function row(
  id: QuotaRow['id'],
  period: QuotaRow['period'],
  used: number | null,
  breakdown: QuotaRow['breakdown'] = [],
  limit = 1_000_000,
): QuotaRow {
  return {
    id,
    period,
    unit: 'requests',
    used,
    limit,
    percent: used === null ? null : (used / limit) * 100,
    projected: null,
    projected_percent: null,
    guard_trigger: false,
    truncated: false,
    breakdown,
    source: 'https://developers.cloudflare.com/',
  };
}

/** A read at `at`: Free's daily Worker and DO requests and monthly R2 Class A, Paid's billing-period Worker CPU. */
function read(
  at: number,
  values: { workers?: number; doRequests?: number; r2a?: number; cpu?: number } = {},
): UsageDoc {
  const day = new Date(at).toISOString().slice(0, 10);
  return {
    ...NO_USAGE,
    fetched_at: at,
    day,
    month: `${day.slice(0, 7)}-01`,
    rows: [
      row(
        'workers_requests',
        'daily',
        values.workers ?? 5000,
        [
          { name: MAIL, value: 3000 },
          { name: TODOFY[0] ?? '', value: 1200 },
          { name: TODOFY[1] ?? '', value: 600 },
          { name: 'retired-worker', value: 200 },
        ],
        100_000,
      ),
      row('do_requests', 'daily', values.doRequests ?? 900, [{ name: MAIL, value: 900 }], 100_000),
      row('r2_class_a', 'monthly', values.r2a ?? 40_000, [{ name: 'synthetic-bucket', value: values.r2a ?? 40_000 }]),
    ],
    paid_rows: [
      row(
        'workers_cpu_ms',
        'monthly',
        values.cpu ?? 1_000_000,
        [{ name: MAIL, value: values.cpu ?? 1_000_000 }],
        30_000_000,
      ),
    ],
    billing_period_start: '2026-11-24',
    billing_period_end: '2026-12-23',
  };
}

function store(): UsageStore {
  const sqlite = homeStore();
  const sql = sqlite.storage.sql;
  return new UsageStore(
    sql,
    <T extends Record<string, SqlStorageValue>>(query: string, ...values: SqlStorageValue[]): T[] =>
      sql.exec<T>(query, ...values).toArray(),
    REGISTRY,
  );
}

const window = (fields: Partial<WindowRecord> & Pick<WindowRecord, 'starts_at' | 'ends_at'>): WindowRecord => ({
  id: `w-${String(fields.starts_at)}`,
  quota: 'do_requests',
  extra: null,
  via: 'owner_home',
  run_id: null,
  created_at: fields.starts_at,
  ...fields,
});

describe('the days', () => {
  it("writes a day once a later day's read replaces its last read, each line it measures, by app", () => {
    const usage = store();
    // The same day's read writes nothing.
    expect(usage.rollover(read(LAST_READ), LAST_READ + 10 * 60_000)).toBe(0);
    expect(usage.rollover(read(LAST_READ), Date.parse('2026-12-02T00:00:00Z'))).toBe(4);
    const days = usage.daysOn([D]);
    const workers = days.find((day) => day.quota === 'workers_requests');
    // Todofy's two Workers are one app; an unregistered script keeps its key.
    expect(workers).toMatchObject({
      day: D,
      used: 5000,
      read_at: LAST_READ,
      cum: null,
      period: null,
      top: [
        { app: 'mail-hero', value: 3000 },
        { app: 'todofy', value: 1800 },
        { name: 'retired-worker', value: 200 },
      ],
    });
    // R2 Class A on the month's first day is the month's total; Workers CPU in the middle of a billing period with no
    // day before it is not known.
    expect(days.find((day) => day.quota === 'r2_class_a')).toMatchObject({ used: 40_000, cum: 40_000, period: D });
    expect(days.find((day) => day.quota === 'workers_cpu_ms')).toMatchObject({
      used: null,
      cum: 1_000_000,
      period: '2026-11-24',
      top: [],
    });
    // Writing it again writes the same.
    expect(usage.rollover(read(LAST_READ), Date.parse('2026-12-02T12:00:00Z'))).toBe(4);
    expect(usage.daysOn([D])).toEqual(days);
  });

  it("turns a period's total into the day's growth since the day before, each app's too, and none across a gap", () => {
    const usage = store();
    usage.rollover(read(LAST_READ, { cpu: 1_000_000, r2a: 40_000 }), LAST_READ + DAY);
    usage.rollover(read(LAST_READ + DAY, { cpu: 1_600_000, r2a: 52_000 }), LAST_READ + 2 * DAY);
    const next = usage.daysOn([dayOffset(D, 1)]);
    expect(next.find((day) => day.quota === 'workers_cpu_ms')).toMatchObject({
      used: 600_000,
      cum: 1_600_000,
      top: [{ app: 'mail-hero', value: 600_000 }],
    });
    expect(next.find((day) => day.quota === 'r2_class_a')).toMatchObject({
      used: 12_000,
      top: [{ name: 'synthetic-bucket', value: 12_000 }],
    });
    // Two days on with no row between: the growth spans both, so the day is unknown.
    usage.rollover(read(LAST_READ + 3 * DAY, { cpu: 2_500_000 }), LAST_READ + 4 * DAY);
    expect(usage.daysOn([dayOffset(D, 3)]).find((day) => day.quota === 'workers_cpu_ms')).toMatchObject({
      used: null,
      cum: 2_500_000,
    });
  });

  it("leaves a day unknown when its last read came over an hour before its end, and a period's total's next day too", () => {
    const usage = store();
    // Reads failed from 05:00 on: the next day's first read writes the 05:00 one.
    const early = Date.parse(`${D}T05:00:00Z`);
    usage.rollover(read(early, { doRequests: 300, cpu: 1_000_000 }), Date.parse('2026-12-02T00:00:00Z'));
    const day = usage.daysOn([D]);
    expect(day.find((record) => record.quota === 'do_requests')).toMatchObject({ used: null, top: [], read_at: early });
    expect(day.find((record) => record.quota === 'workers_cpu_ms')).toMatchObject({ used: null, cum: 1_000_000 });
    // The next day is read to its end, but its growth would span the hours the day before missed.
    usage.rollover(read(LAST_READ + DAY, { cpu: 1_600_000 }), LAST_READ + 2 * DAY);
    const next = usage.daysOn([dayOffset(D, 1)]);
    expect(next.find((record) => record.quota === 'workers_cpu_ms')).toMatchObject({ used: null, cum: 1_600_000 });
    expect(next.find((record) => record.quota === 'do_requests')).toMatchObject({ used: 900 });
    // One failed read at the end (the last one at 23:00) still leaves the day known.
    const late = store();
    late.rollover(read(LAST_READ - 30 * 60_000, { doRequests: 700 }), LAST_READ + DAY);
    expect(late.daysOn([D]).find((record) => record.quota === 'do_requests')).toMatchObject({ used: 700 });
  });

  it(`prunes days older than ${String(HISTORY_DAYS)} days and windows ended more than ${String(WINDOW_KEEP_DAYS)} days ago`, () => {
    const usage = store();
    usage.rollover(read(LAST_READ), LAST_READ + DAY);
    const now = LAST_READ + DAY;
    usage.add(window({ id: 'w-old', starts_at: now - 40 * DAY, ends_at: now - 36 * DAY }), now);
    usage.add(window({ id: 'w-kept', starts_at: now - 40 * DAY, ends_at: now - 34 * DAY }), now);
    usage.prune(Date.parse(`${dayOffset(D, HISTORY_DAYS)}T01:00:00Z`) - DAY);
    expect(usage.daysOn([D])).toHaveLength(4);
    usage.prune(Date.parse(`${dayOffset(D, HISTORY_DAYS + 1)}T01:00:00Z`));
    expect(usage.daysOn([D])).toEqual([]);
    const fresh = store();
    fresh.add(window({ id: 'w-old', starts_at: now - 40 * DAY, ends_at: now - 36 * DAY }), now);
    fresh.add(window({ id: 'w-kept', starts_at: now - 40 * DAY, ends_at: now - 34 * DAY }), now);
    fresh.prune(now);
    expect(fresh.windows().map((kept) => kept.id)).toEqual(['w-kept']);
  });

  it('keeps the five largest measured keys of a breakdown, summed by app', () => {
    const many = row('workers_requests', 'daily', 10, [
      { name: TODOFY[0] ?? '', value: 4 },
      { name: TODOFY[1] ?? '', value: 3 },
      { name: 'unknown', value: 2 },
      { name: MAIL, value: 1 },
    ]);
    expect(consumersOf(many, REGISTRY)).toEqual([
      { app: 'todofy', value: 7 },
      { name: 'unknown', value: 2 },
      { app: 'mail-hero', value: 1 },
    ]);
    // Workers AI models have no app.
    expect(consumersOf({ ...many, id: 'ai_neurons', breakdown: [{ name: MAIL, value: 5 }] }, REGISTRY)).toEqual([
      { name: MAIL, value: 5 },
    ]);
  });
});

describe('the baseline and the anomaly', () => {
  it('is the median of the same weekday in the four weeks before, and none without all four', () => {
    expect(baselineDays('2026-12-29')).toEqual(['2026-12-22', '2026-12-15', '2026-12-08', '2026-12-01']);
    expect(baselineOf([100, 300, 200, 400])).toBe(250);
    expect(baselineOf([100, 300, 200])).toBeNull();
    expect(baselineOf([100, null, 200, 400])).toBeNull();
  });

  it(`judges a day above ${String(ANOMALY_FACTOR)} times its baseline, unless a window of its line or of every line overlaps it`, () => {
    const day = '2026-12-29';
    const start = Date.parse(`${day}T00:00:00Z`);
    expect(isHigh(750, 250)).toBe(false);
    expect(anomalyOf('do_requests', day, 800, 250, [])).toEqual({
      quota: 'do_requests',
      day,
      used: 800,
      baseline: 250,
      ratio: 3.2,
    });
    // A zero baseline gives no ratio; without a baseline nothing is judged.
    expect(anomalyOf('do_requests', day, 800, 0, [])).toBeNull();
    expect(anomalyOf('do_requests', day, 800, null, [])).toBeNull();
    // Explained by a window that overlaps the day, of the line or of every line; not by another line's or one that ended before.
    expect(
      anomalyOf('do_requests', day, 800, 250, [window({ starts_at: start + 23 * HOUR, ends_at: start + 30 * HOUR })]),
    ).toBeNull();
    expect(
      anomalyOf('do_requests', day, 800, 250, [
        window({ quota: ALL_LINES, starts_at: start - HOUR, ends_at: start + HOUR }),
      ]),
    ).toBeNull();
    expect(
      anomalyOf('do_requests', day, 800, 250, [
        window({ quota: 'workers_requests', starts_at: start, ends_at: start + DAY }),
      ]),
    ).not.toBeNull();
    expect(
      anomalyOf('do_requests', day, 800, 250, [window({ starts_at: start - 2 * HOUR, ends_at: start })]),
    ).not.toBeNull();
  });

  it("finds yesterday's anomalies only with four weeks of days, and lets a window explain them", () => {
    const usage = store();
    // Five Tuesdays: four ordinary ones, then one with 3.2 times their median of DO requests.
    const tuesdays = [0, 7, 14, 21, 28].map((offset) => dayOffset(D, offset));
    const values = [200, 300, 200, 300, 800];
    tuesdays.forEach((day, index) => {
      const at = Date.parse(`${day}T23:30:00Z`);
      usage.rollover(read(at, { doRequests: values[index] ?? 0 }), at + HOUR);
    });
    const wednesday = Date.parse(`${dayOffset(D, 29)}T06:00:00Z`);
    const doc = usage.forecast(read(wednesday), 'paid', [], false, wednesday);
    expect(doc.anomalies).toEqual([{ quota: 'do_requests', day: tuesdays[4], used: 800, baseline: 250, ratio: 3.2 }]);
    // With three weeks only (the oldest Tuesday gone), nothing is judged.
    const short = store();
    tuesdays.slice(1).forEach((day, index) => {
      const at = Date.parse(`${day}T23:30:00Z`);
      short.rollover(read(at, { doRequests: values[index + 1] ?? 0 }), at + HOUR);
    });
    expect(short.forecast(read(wednesday), 'paid', [], false, wednesday).anomalies).toEqual([]);
    // A window the owner registers over it afterwards explains it.
    const tuesday = Date.parse(`${tuesdays[4] ?? ''}T00:00:00Z`);
    expect(usage.add(window({ starts_at: tuesday + 10 * HOUR, ends_at: tuesday + 12 * HOUR }), wednesday).ok).toBe(
      true,
    );
    expect(usage.forecast(read(wednesday), 'paid', [], false, wednesday).anomalies).toEqual([]);
  });

  it('keeps a day explained once its window is pruned or made room, and marks the written days a later window covers', () => {
    const usage = store();
    const tuesday = Date.parse(`${D}T00:00:00Z`);
    usage.add(
      window({ id: 'w-day', starts_at: tuesday + 10 * HOUR, ends_at: tuesday + 12 * HOUR }),
      tuesday + 9 * HOUR,
    );
    usage.rollover(read(LAST_READ), LAST_READ + HOUR);
    expect(usage.daysOn([D]).find((day) => day.quota === 'do_requests')).toMatchObject({ explained: true });
    expect(usage.daysOn([D]).find((day) => day.quota === 'workers_requests')).not.toHaveProperty('explained');
    // Its window gone with the retention, the history still marks the day.
    const later = LAST_READ + 36 * DAY;
    usage.prune(later);
    expect(usage.windows()).toEqual([]);
    expect(usage.history('do_requests', 90, NO_USAGE, later).days.find((day) => day.day === D)).toMatchObject({
      explained: true,
    });
    expect(usage.history('workers_requests', 90, NO_USAGE, later).days.find((day) => day.day === D)).toMatchObject({
      explained: false,
    });
    // A window registered afterwards over a written day marks it too (every line's here).
    usage.add(window({ id: 'w-all', quota: ALL_LINES, starts_at: tuesday, ends_at: tuesday + HOUR }), later);
    expect(usage.daysOn([D]).every((day) => day.explained === true)).toBe(true);
  });

  it('keeps yesterday explained when its window made room for later ones the same day', () => {
    const usage = store();
    const tuesdays = [0, 7, 14, 21, 28].map((offset) => dayOffset(D, offset));
    const last = Date.parse(`${tuesdays[4] ?? ''}T00:00:00Z`);
    usage.add(window({ id: 'w-tuesday', starts_at: last + 10 * HOUR, ends_at: last + 12 * HOUR }), last);
    [200, 300, 200, 300, 800].forEach((used, index) => {
      const at = Date.parse(`${tuesdays[index] ?? ''}T23:30:00Z`);
      usage.rollover(read(at, { doRequests: used }), at + HOUR);
    });
    const wednesday = Date.parse(`${dayOffset(D, 29)}T06:00:00Z`);
    for (let k = 0; k < WINDOWS_KEPT; k++) {
      usage.add(
        window({
          id: `w-later-${String(k)}`,
          quota: 'workers_requests',
          starts_at: last + 13 * HOUR + k,
          ends_at: last + 14 * HOUR + k,
        }),
        wednesday,
      );
    }
    expect(usage.get('w-tuesday')).toBeNull();
    expect(usage.forecast(read(wednesday), 'paid', [], false, wednesday).anomalies).toEqual([]);
  });
});

describe('the windows', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const today = Date.parse('2026-12-10T00:00:00Z');

  it(`holds the owner's from the UTC day 7 days back to 30 days ahead, ${String(WINDOW_MAX_DAYS)} days long at most, an amount only for one line`, () => {
    const ask = { quota: 'do_requests' as const, starts_at: now, ends_at: now + DAY, extra: 1000 };
    expect(windowValid(ask, now)).toBe(true);
    expect(windowValid({ ...ask, starts_at: today - 7 * DAY, ends_at: now + HOUR }, now)).toBe(true);
    expect(windowValid({ ...ask, starts_at: today - 7 * DAY - 1 }, now)).toBe(false);
    expect(windowValid({ ...ask, starts_at: now + 30 * DAY, ends_at: now + 31 * DAY }, now)).toBe(false);
    expect(windowValid({ ...ask, ends_at: now + WINDOW_MAX_DAYS * DAY }, now)).toBe(true);
    expect(windowValid({ ...ask, ends_at: now + WINDOW_MAX_DAYS * DAY + 1 }, now)).toBe(false);
    // One already over explains the days it covered.
    expect(windowValid({ ...ask, starts_at: now - DAY, ends_at: now - HOUR }, now)).toBe(true);
    expect(windowValid({ ...ask, ends_at: ask.starts_at }, now)).toBe(false);
    expect(windowValid({ ...ask, quota: ALL_LINES }, now)).toBe(false);
    expect(windowValid({ ...ask, quota: ALL_LINES, extra: null }, now)).toBe(true);
    expect(windowValid({ ...ask, extra: -1 }, now)).toBe(false);
    expect(windowValid({ ...ask, extra: Number.POSITIVE_INFINITY }, now)).toBe(false);
    expect(windowValid({ ...ask, quota: 'd1_storage' as never }, now)).toBe(false);
  });

  it(`keeps at most ${String(WINDOWS_OPEN_MAX)} open or to come, and the oldest ended make room for ${String(WINDOWS_KEPT)} in all`, () => {
    const usage = store();
    for (let k = 0; k < WINDOWS_KEPT - 1; k++)
      expect(
        usage.add(window({ id: `w-ended-${String(k)}`, starts_at: now - 30 * DAY + k, ends_at: now - DAY + k }), now)
          .ok,
      ).toBe(true);
    for (let k = 0; k < WINDOWS_OPEN_MAX; k++)
      expect(usage.add(window({ id: `w-open-${String(k)}`, starts_at: now + k, ends_at: now + DAY }), now).ok).toBe(
        true,
      );
    expect(usage.add(window({ id: 'w-one-more', starts_at: now, ends_at: now + DAY }), now)).toEqual({
      ok: false,
      code: 'window_limit',
    });
    const kept = usage.windows().map((kept) => kept.id);
    expect(kept).toHaveLength(WINDOWS_KEPT);
    expect(kept.filter((id) => id.startsWith('w-open-'))).toHaveLength(WINDOWS_OPEN_MAX);
    // The oldest ended ones went first.
    expect(kept).not.toContain('w-ended-0');
    expect(kept).toContain(`w-ended-${String(WINDOWS_KEPT - 2)}`);
  });

  it('ends one under way now with its amount cut to the part it lasted, removes one to come, and finds no ended one', () => {
    const usage = store();
    usage.add(window({ id: 'w-now', starts_at: now - 2 * DAY, ends_at: now + 2 * DAY, extra: 4000 }), now);
    usage.add(window({ id: 'w-later', starts_at: now + DAY, ends_at: now + 2 * DAY }), now);
    expect(usage.end('w-now', now)).toEqual({
      ok: true,
      window: expect.objectContaining({ ends_at: now, extra: 2000 }) as WindowRecord,
    });
    expect(usage.end('w-now', now + HOUR)).toEqual({ ok: false });
    expect(usage.end('w-later', now)).toEqual({ ok: true, window: null });
    expect(usage.get('w-later')).toBeNull();
    expect(usage.end('w-none', now)).toEqual({ ok: false });
  });

  it('spreads its amount evenly over it', () => {
    const windows = [
      window({ starts_at: now, ends_at: now + 4 * DAY, extra: 400 }),
      window({ quota: ALL_LINES, starts_at: now, ends_at: now + DAY }),
    ];
    expect(expectedIn(windows, 'do_requests', now + DAY, now + 2 * DAY)).toBe(100);
    expect(expectedIn(windows, 'do_requests', now - DAY, now + 10 * DAY)).toBe(400);
    expect(expectedIn(windows, 'workers_requests', now, now + DAY)).toBe(0);
  });
});

describe('the exhaustion forecast', () => {
  // 10 days before the Paid billing period ends.
  const now = Date.parse('2026-12-14T00:00:00Z');
  const usage: UsageDoc = { ...read(now), billing_period_start: '2026-11-24', billing_period_end: '2026-12-23' };
  const period = periodOf('paid', usage);
  const doRow = row('do_requests', 'monthly', 400_000);
  const days = (values: (number | null)[]): { day: string; used: number | null }[] =>
    values.map((used, k) => ({ day: dayOffset('2026-12-14', -(k + 1)), used }));
  const seven = days([50_000, 50_000, 50_000, 50_000, 50_000, 50_000, 50_000]);

  it('takes the period of the plan: the billing period, or the UTC month on Free', () => {
    expect(period).toEqual({ start: Date.parse('2026-11-24T00:00:00Z'), end: Date.parse('2026-12-24T00:00:00Z') });
    expect(periodOf('free', usage)).toEqual({
      start: Date.parse('2026-12-01T00:00:00Z'),
      end: Date.parse('2027-01-01T00:00:00Z'),
    });
  });

  it('lasts when the rate leaves something at the period end, and says what', () => {
    if (period === null) throw new Error('no period');
    // 600,000 left at 50,000 a day: 12 days, the period ends in 10 with 100,000 left.
    expect(forecastOf('do_requests', doRow, period, { recent: seven, windows: [] }, now)).toMatchObject({
      quota: 'do_requests',
      used: 400_000,
      limit: 1_000_000,
      period_end: '2026-12-23',
      period_days_left: 10,
      rate: 50_000,
      rate_days: 7,
      window_extra: 0,
      days_left: null,
      runs_out: false,
      remaining_at_period_end: 100_000,
      window_ends_at: null,
      remaining_after_window: null,
      windows: 0,
      period_days: 30,
    });
  });

  it("runs out when a window's expected extra is counted, and states the remainder after the window", () => {
    if (period === null) throw new Error('no period');
    // 210,000 expected over the next seven days: 390,000 left for the rate, 7.8 days.
    const ahead = window({ starts_at: now, ends_at: now + 7 * DAY, extra: 210_000 });
    expect(forecastOf('do_requests', doRow, period, { recent: seven, windows: [ahead] }, now)).toMatchObject({
      rate: 50_000,
      window_extra: 210_000,
      days_left: 7.8,
      runs_out: true,
      remaining_at_period_end: -110_000,
      window_ends_at: '2026-12-21T00:00:00.000Z',
      remaining_after_window: 40_000,
      windows: 1,
    });
  });

  it("counts a window's expected extra as it falls due, so the days left are when the allowance really runs out", () => {
    if (period === null) throw new Error('no period');
    // 600,000 left at 50,000 a day and 700,000 expected over the next seven days: 150,000 a day, 4 days.
    expect(
      forecastOf(
        'do_requests',
        doRow,
        period,
        { recent: seven, windows: [window({ starts_at: now, ends_at: now + 7 * DAY, extra: 700_000 })] },
        now,
      ),
    ).toMatchObject({ runs_out: true, days_left: 4 });
    // Free's UTC month, 18 days left: 300,000 left at 10,000 a day, and 320,000 expected over two days from day 10. Ten
    // days use 100,000; the window's two use 340,000, so the rest goes 200/340 of the way into it.
    const month = periodOf('free', usage);
    if (month === null) throw new Error('no period');
    const later = window({ starts_at: now + 10 * DAY, ends_at: now + 12 * DAY, extra: 320_000 });
    const tenThousand = days([10_000, 10_000, 10_000, 10_000, 10_000, 10_000, 10_000]);
    expect(
      forecastOf(
        'do_requests',
        row('do_requests', 'monthly', 700_000),
        month,
        { recent: tenThousand, windows: [later] },
        now,
      ),
    ).toMatchObject({ rate: 10_000, window_extra: 320_000, runs_out: true, days_left: 11.2 });
    expect(daysUntilOut([later], 'do_requests', { remaining: 300_000, rate: 10_000 }, now, month.end)).toBeCloseTo(
      10 + (2 * 200_000) / 340_000,
      9,
    );
    // Nothing left is now; a rate of zero and no window last.
    expect(daysUntilOut([], 'do_requests', { remaining: 0, rate: 10_000 }, now, month.end)).toBe(0);
    expect(daysUntilOut([], 'do_requests', { remaining: 300_000, rate: 0 }, now, month.end)).toBe(
      Number.POSITIVE_INFINITY,
    );
  });

  it("takes a past window's expected extra out of the days it overlapped, and needs three known days", () => {
    if (period === null) throw new Error('no period');
    const past = window({ starts_at: now - 7 * DAY, ends_at: now, extra: 70_000 });
    expect(forecastOf('do_requests', doRow, period, { recent: seven, windows: [past] }, now)).toMatchObject({
      rate: 40_000,
      rate_days: 7,
      runs_out: false,
      remaining_at_period_end: 200_000,
    });
    expect(
      forecastOf(
        'do_requests',
        doRow,
        period,
        { recent: days([50_000, null, 50_000, null, null, null, null]), windows: [] },
        now,
      ),
    ).toBeNull();
    expect(
      forecastOf('do_requests', doRow, period, { recent: days([90_000, null, 60_000, 30_000]), windows: [] }, now),
    ).toMatchObject({
      rate: 60_000,
      rate_days: 3,
      days_left: null,
      runs_out: false,
      remaining_at_period_end: 0,
    });
    expect(
      forecastOf('do_requests', doRow, period, { recent: days([90_000, 75_000, 60_000]), windows: [] }, now),
    ).toMatchObject({
      runs_out: true,
      days_left: 8,
    });
  });

  it("forecasts the active plan's monthly rows only on a fresh read, Durable Object requests first", () => {
    const history = store();
    for (let k = 7; k >= 1; k--) {
      const at = Date.parse(`${dayOffset('2026-12-14', -k)}T23:30:00Z`);
      history.rollover(read(at, { workers: 1000, doRequests: 50_000 }), at + HOUR);
    }
    const rows = [row('workers_requests', 'monthly', 4_000_000, [], 10_000_000), doRow, row('ai_neurons', 'daily', 10)];
    const doc = history.forecast(usage, 'paid', rows, true, now);
    expect(doc.forecasts.map((forecast) => forecast.quota)).toEqual(['do_requests', 'workers_requests']);
    expect(history.forecast(usage, 'paid', rows, false, now).forecasts).toEqual([]);
    expect(forecastsView(doc.forecasts)[0]).not.toHaveProperty('period_days');
  });
});

describe("the brief's headline", () => {
  const forecast = (fields: Partial<Forecast>): Forecast => ({
    quota: 'do_requests',
    used: 0,
    limit: 1000,
    period_end: '2026-12-23',
    period_days_left: 10,
    rate: 10,
    rate_days: 7,
    window_extra: 0,
    days_left: null,
    runs_out: false,
    remaining_at_period_end: 900,
    window_ends_at: null,
    remaining_after_window: null,
    windows: 0,
    period_days: 30,
    ...fields,
  });

  it('names the line that runs out first, counting a reset for one that lasts its period, Durable Object requests first', () => {
    expect(headlineOf([])).toBeNull();
    expect(
      headlineOf([
        forecast({ quota: 'workers_requests', runs_out: true, days_left: 4 }),
        forecast({ runs_out: true, days_left: 6 }),
      ]),
    ).toEqual({ row: 'workers_requests', days_left: 4 });
    // Lasts its period: the period's 10 days, then a whole allowance at 10 a day is 100 days, more than a period of 30.
    expect(headlineOf([forecast({})])).toEqual({ row: 'do_requests', days_left: 40 });
    // At 500 a day a whole allowance lasts 2 days after the reset.
    expect(headlineOf([forecast({ rate: 500 })])).toEqual({ row: 'do_requests', days_left: 12 });
    expect(headlineOf([forecast({ rate: 0 })])).toEqual({ row: 'do_requests', days_left: 40 });
    expect(headlineOf([forecast({}), forecast({ quota: 'workers_requests' })])).toEqual({
      row: 'do_requests',
      days_left: 40,
    });
  });
});

describe("the line an item names for Home's operation usage_window", () => {
  it("is a Cloudflare item's line, else every line", () => {
    expect(lineOfItem({ app: 'cloudflare', code: 'do_requests_exhaustion' })).toBe('do_requests');
    expect(lineOfItem({ app: 'cloudflare', code: 'd1_rows_read_projected_high' })).toBe('d1_rows_read');
    expect(lineOfItem({ app: 'cloudflare', code: 'do_namespace_duration_high' })).toBe(ALL_LINES);
    expect(lineOfItem({ app: 'mail-hero', code: 'do_requests_high' })).toBe(ALL_LINES);
    expect(lineOfItem(null)).toBe(ALL_LINES);
    expect(HISTORY_LINES).not.toContain('r2_storage');
  });

  it("starts at the UTC day before's start from a line's anomaly item, the day the item is about, else now", () => {
    const now = Date.parse('2026-12-10T00:20:00Z');
    expect(windowStartOf({ app: 'cloudflare', code: 'do_requests_anomaly' }, now)).toBe(
      Date.parse('2026-12-09T00:00:00Z'),
    );
    expect(windowStartOf({ app: 'cloudflare', code: 'do_requests_exhaustion' }, now)).toBe(now);
    expect(windowStartOf({ app: 'cloudflare', code: 'do_requests_high' }, now)).toBe(now);
    expect(windowStartOf({ app: 'mail-hero', code: 'do_requests_anomaly' }, now)).toBe(now);
    expect(windowStartOf(null, now)).toBe(now);
  });
});
