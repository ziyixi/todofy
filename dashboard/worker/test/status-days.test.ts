/**
 * Home's status history (src/status-days.ts, docs/design.md §21) on HomeState's real schema in node:sqlite: a day's
 * slots, the worse state of one slot, the reasons' bound, the entries left out and the retention. Synthetic values.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import type { EntryState, Level } from '../src/api-types.ts';
import {
  NO_SLOT,
  REASONS_MAX,
  SLOTS_PER_DAY,
  STATUS_DAYS_KEPT,
  StatusDays,
  COUNTS_MAX,
  dailyCounts,
  withTick,
  type EntryDay,
} from '../src/status-days.ts';
import { tracedCounters, PUBLIC_MAP } from '../src/system-map.ts';
import { amounts } from '../src/system-overview.ts';
import { closeStores, homeStore } from './backup-fixture.ts';

afterEach(closeStores);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MIDNIGHT = Date.parse('2026-12-01T00:00:00Z');

const state = (id: string, level: Level, reason: string | null = null): EntryState => ({
  id,
  level,
  reason,
  checked_at: null,
  consecutive_failures: 0,
  top_signals: [],
  metric: null,
});

function history(): StatusDays {
  const { sql } = homeStore().storage;
  return new StatusDays(sql, (query, ...values) => sql.exec(query, ...values).toArray() as never);
}

describe('the status history', () => {
  it('records rolling readings by slot so the weekly total uses disjoint windows', () => {
    const { sql } = homeStore().storage;
    const days = new StatusDays(
      sql,
      (query, ...values) => sql.exec(query, ...values).toArray() as never,
      tracedCounters(PUBLIC_MAP),
    );
    const tick = (at: number, value: number) => {
      days.record([state('todofy', 'ok')], at, { todofy: { received_24h: value } });
    };
    tick(MIDNIGHT, 80);
    tick(MIDNIGHT + 6 * HOUR, 30);
    tick(MIDNIGHT + 23 * HOUR, 10);
    const now = MIDNIGHT + DAY + 6 * HOUR;
    tick(now, 40);
    const history = days.days('2026-12-01', '2026-12-02');
    expect(history[0]?.entries.todofy?.ticks?.received_24h?.[12]).toBe(30);
    const statuses = {
      todofy: { status: { counters: { received_24h: 40 } }, status_at: now },
    } as unknown as Parameters<typeof amounts>[0]['statuses'];
    const value = amounts({ days: history, statuses, now })({
      entry: 'todofy',
      counter: 'received_24h',
      kind: 'rolling',
      unit: '封',
    });
    expect(value).toMatchObject({ last_day: 40, last_week: 70, days: [{ day: '2026-12-01', value: 10 }] });
  });

  it('writes each tick into its half hour and leaves the others unwritten', () => {
    const days = history();
    days.record([state('mail', 'ok'), state('site', 'link'), state('notes', 'unmonitored')], MIDNIGHT);
    days.record([state('mail', 'warning', 'queue_old')], MIDNIGHT + HOUR);
    days.record([state('mail', 'critical', 'probe_failed')], MIDNIGHT + DAY - 1);
    const [day] = days.days('2026-12-01', '2026-12-01');
    expect(Object.keys(day?.entries ?? {})).toEqual(['mail']);
    expect(day?.entries.mail).toEqual({
      slots: `o${NO_SLOT}w${NO_SLOT.repeat(SLOTS_PER_DAY - 4)}c`,
      reasons: { queue_old: 1, probe_failed: 1 },
    });
  });

  it('keeps a traced counter at every half hour, and only that one', () => {
    const { sql } = homeStore().storage;
    const days = new StatusDays(sql, (query, ...values) => sql.exec(query, ...values).toArray() as never, {
      mail: new Set(['messages_today']),
    });
    const tick = (at: number, messages_today: number) => {
      days.record([state('mail', 'ok')], at, { mail: { messages_today, failures_today: 1 } });
    };
    tick(MIDNIGHT + HOUR, 3);
    tick(MIDNIGHT + 2 * HOUR, 5);
    const day = days.days('2026-12-01', '2026-12-01')[0]?.entries.mail;
    expect(day?.counts).toEqual({ messages_today: 5, failures_today: 1 });
    expect(day?.ticks).toEqual({ messages_today: [null, null, 3, null, 5] });
  });

  it('keeps the worse of two states in one half hour', () => {
    const days = history();
    days.record([state('mail', 'warning', 'queue_old')], MIDNIGHT);
    days.record([state('mail', 'ok')], MIDNIGHT + 60_000);
    days.record([state('mail', 'critical', 'probe_failed')], MIDNIGHT + 120_000);
    expect(days.days('2026-12-01', '2026-12-01')[0]?.entries.mail?.slots[0]).toBe('c');
  });

  it('counts the reasons after the first few as other', () => {
    let day: EntryDay = { slots: NO_SLOT.repeat(SLOTS_PER_DAY), reasons: {} };
    for (let slot = 0; slot < REASONS_MAX + 2; slot++) day = withTick(day, slot, 'warning', `reason_${String(slot)}`);
    expect(Object.keys(day.reasons)).toHaveLength(REASONS_MAX + 1);
    expect(day.reasons).toMatchObject({ reason_0: 1, other: 2 });
  });

  it('keeps the highest value of each daily counter beside the states', () => {
    const days = history();
    days.record([state('mail', 'ok'), state('site', 'ok')], MIDNIGHT, { mail: { ingest_today_messages: 3 }, site: {} });
    days.record([state('mail', 'warning', 'queue_old')], MIDNIGHT + HOUR, { mail: { ingest_today_messages: 9 } });
    days.record([state('mail', 'ok')], MIDNIGHT + 2 * HOUR, { mail: { ingest_today_messages: 8, sent_today: 1 } });
    days.record([state('mail', 'ok')], MIDNIGHT + 3 * HOUR);
    const entries = days.days('2026-12-01', '2026-12-01')[0]?.entries;
    expect(entries?.mail).toMatchObject({
      counts: { ingest_today_messages: 9, sent_today: 1 },
      reasons: { queue_old: 1 },
    });
    expect(entries?.site).not.toHaveProperty('counts');
  });

  it('takes the counters of a day only from a status read that day', () => {
    const read = (at: number | null, counters: Record<string, number>) =>
      dailyCounts({ status: { counters } as unknown as OpsStatus, status_at: at }, MIDNIGHT + HOUR);
    const counters = { received_24h: 5, fetches_today: 40, ingest_today_bytes: 7, watches_active: 3, yesterday_max: 1 };
    expect(read(MIDNIGHT, counters)).toEqual({ fetches_today: 40, ingest_today_bytes: 7, received_24h: 5 });
    expect(read(MIDNIGHT - 1, counters)).toBeNull();
    expect(read(null, counters)).toBeNull();
    const many = Object.fromEntries(Array.from({ length: COUNTS_MAX + 4 }, (_, n) => [`n${String(n)}_today`, n]));
    expect(Object.keys(read(MIDNIGHT, many) ?? {})).toHaveLength(COUNTS_MAX);
  });

  it('answers the days asked, oldest first, and drops those past the retention', () => {
    const days = history();
    for (const offset of [0, 1, STATUS_DAYS_KEPT + 1]) days.record([state('mail', 'ok')], MIDNIGHT + offset * DAY);
    expect(days.days('2026-12-01', '2026-12-02').map((day) => day.day)).toEqual(['2026-12-01', '2026-12-02']);
    days.prune(MIDNIGHT + (STATUS_DAYS_KEPT + 1) * DAY);
    expect(days.days('2026-01-01', '2030-01-01').map((day) => day.day)).toEqual(['2026-12-02', '2027-03-02']);
  });
});
