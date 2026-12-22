/**
 * The outbox on real SQLite (node:sqlite) against an in-memory TaskInbox that keeps tasks by request_id, as Tasks does:
 * each reminder makes one task whatever fails. Watch's workerd suite runs the same code in a Durable Object.
 */
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { CreateInboxTaskRequest } from '@ziyixi/proto/tasks/inbox/v1/task_inbox_wire';
import {
  OUTBOX_SCHEMA,
  outboxOps,
  pruneOutbox,
  settleOutbox,
  TaskOutbox,
  type OutboxSql,
  type SqlValue,
} from '../src/index.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-10-01T10:00:00Z');

/** What the next calls to TaskInbox do: an ErrorCode is thrown; `lose` creates the task and loses the answer; `hang` never answers. */
type Failure = 'unavailable' | 'daily_limit' | 'invalid_input' | 'lose' | 'hang' | null;

let db: DatabaseSync;
let sql: OutboxSql;
let outbox: TaskOutbox;
let failure: Failure;
let created: Map<string, CreateInboxTaskRequest>;
let calls: CreateInboxTaskRequest[];

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  db = new DatabaseSync(':memory:');
  for (const statement of OUTBOX_SCHEMA) db.exec(statement);
  sql = {
    all: (query, ...params) => db.prepare(query).all(...params),
    run: (query, ...params) => Number(db.prepare(query).run(...params).changes),
  };
  failure = null;
  created = new Map();
  calls = [];
  const tasks = {
    createInboxTask: async (request: CreateInboxTaskRequest) => {
      calls.push(request);
      if (failure === 'hang') await new Promise(() => undefined);
      if (failure !== null && failure !== 'lose') throw new Error(failure);
      const replayed = created.has(request.request_id);
      created.set(request.request_id, request);
      if (failure === 'lose') throw new Error('Network connection lost.');
      return { task_id: `task-${request.request_id}`, subtask_ids: [], replayed };
    },
  };
  outbox = new TaskOutbox(sql, tasks, { first: 'digest' });
});

const row = (id: string, ...columns: string[]): Record<string, SqlValue> => ({
  ...(db.prepare(`SELECT ${columns.join(', ')} FROM intents WHERE intent_id = ?`).get(id) as Record<string, SqlValue>),
});
const titles = (): string[] => [...created.values()].map((task) => task.title);

describe('a reminder', () => {
  it('is one task, however often its reason is added', async () => {
    expect(outbox.add({ id: 'backup-2026-10-01', kind: 'notice' }, { title: 'Backup failed' }, T0, [7])).toBe(true);
    expect(outbox.nextAt()).toBe(T0);
    expect(outbox.add({ id: 'backup-2026-10-01', kind: 'notice' }, { title: 'Backup failed again' }, T0)).toBe(true);
    await outbox.flush(T0);
    outbox.add({ id: 'backup-2026-10-01', kind: 'notice' }, { title: 'And again' }, T0 + HOUR);
    await outbox.flush(T0 + HOUR);
    expect(titles()).toEqual(['Backup failed']);
    expect(calls).toHaveLength(1);
    // Its text is gone once the task exists.
    expect(row('backup-2026-10-01', 'state', 'last_code', 'payload', 'event_ids', 'day', 'recorded_at')).toEqual({
      state: 'recorded',
      last_code: 'created',
      payload: '',
      event_ids: '[]',
      day: '2026-10-01',
      recorded_at: T0,
    });
    expect(outbox.nextAt()).toBeNull();
  });

  it('goes with the transaction that records its reason', async () => {
    db.exec('BEGIN');
    outbox.add({ id: 'undone', kind: 'notice' }, { title: 'Undone' }, T0);
    db.exec('ROLLBACK');
    await outbox.flush(T0);
    expect(calls).toEqual([]);
  });

  it('that TaskInbox would refuse is not added', () => {
    expect(outbox.add({ id: 'empty', kind: 'notice' }, { title: ' ' }, T0)).toBe(false);
    expect(outbox.nextAt()).toBeNull();
  });

  it('is sent again with the same bytes until its task exists', async () => {
    outbox.add({ id: 'n', kind: 'notice' }, { title: 'Synthetic', description: 'Synthetic' }, T0);
    failure = 'unavailable';
    await outbox.flush(T0);
    expect(outbox.nextAt()).toBe(T0 + 5 * MINUTE);
    await outbox.flush(T0 + MINUTE);
    expect(calls).toHaveLength(1);
    // Nothing is created past the day's limit: the next UTC day.
    failure = 'daily_limit';
    await outbox.flush(T0 + 5 * MINUTE);
    const tomorrow = Date.parse('2026-10-02T00:00:00Z');
    expect(outbox.nextAt()).toBe(tomorrow);
    failure = 'lose';
    await outbox.flush(tomorrow);
    failure = null;
    await outbox.flush(outbox.nextAt() ?? 0);
    expect(new Set(calls.map((call) => JSON.stringify(call))).size).toBe(1);
    expect(titles()).toEqual(['Synthetic']);
    expect(row('n', 'state', 'attempts', 'last_code')).toEqual({
      state: 'recorded',
      attempts: 4,
      last_code: 'replayed',
    });
  });

  it('waits 10 seconds for a Tasks that never answers, then counts the answer as lost', async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    outbox.add({ id: 'n', kind: 'notice' }, { title: 'Synthetic' }, T0);
    failure = 'hang';
    const flushed = outbox.flush(T0);
    await vi.advanceTimersByTimeAsync(10_000);
    await flushed;
    expect(outbox.nextAt()).toBe(T0 + 5 * MINUTE);
    expect(outbox.unsent()).toEqual([]);
  });

  it('ends when it is refused, or after 7 days', async () => {
    outbox.add({ id: 'refused', kind: 'notice' }, { title: 'Refused' }, T0);
    failure = 'invalid_input';
    await outbox.flush(T0);
    expect(row('refused', 'state', 'last_code', 'payload')).toEqual({
      state: 'refused',
      last_code: 'invalid_input',
      payload: '',
    });
    outbox.add({ id: 'late', kind: 'notice' }, { title: 'Late' }, T0);
    failure = null;
    await outbox.flush(T0 + 7 * DAY);
    expect(row('late', 'state', 'last_code', 'payload')).toEqual({
      state: 'expired',
      last_code: 'gave_up',
      payload: '',
    });
    expect(titles()).toEqual([]);
  });
});

describe('many reminders', () => {
  it('leave three at a time, the first kind before the others', async () => {
    for (const n of [1, 2, 3, 4])
      outbox.add({ id: `n${String(n)}`, kind: 'notice' }, { title: `N${String(n)}` }, T0 + n);
    outbox.add({ id: 'digest', kind: 'digest' }, { title: 'Digest' }, T0 + 9);
    await outbox.flush(T0 + 10);
    expect(titles()).toEqual(['Digest', 'N1', 'N2']);
    expect(outbox.slotsTaken(T0 + 10)).toBe(5);
    await outbox.flush(T0 + 10);
    expect(titles()).toHaveLength(5);
    // Yesterday's tasks take none of today's slots.
    expect(outbox.slotsTaken(T0 + DAY)).toBe(0);
  });

  it('that were surely not created can be taken over by another one; one whose answer was lost cannot', async () => {
    outbox.add({ id: 'limited', kind: 'notice' }, { title: 'Limited' }, T0, [1, 2]);
    failure = 'daily_limit';
    await outbox.flush(T0);
    outbox.add({ id: 'lost', kind: 'notice' }, { title: 'Lost' }, T0, [3]);
    failure = 'lose';
    await outbox.flush(T0);
    outbox.add({ id: 'new', kind: 'notice' }, { title: 'New' }, T0, [4]);
    const unsent = outbox.unsent();
    expect(unsent).toEqual([
      { id: 'limited', refs: [1, 2] },
      { id: 'new', refs: [4] },
    ]);
    outbox.supersede(unsent, 'digest', T0);
    expect(row('limited', 'state', 'last_code', 'payload')).toEqual({
      state: 'superseded',
      last_code: 'digest',
      payload: '',
    });
    failure = null;
    await outbox.flush(T0 + DAY);
    expect(titles()).toEqual(['Lost']);
  });
});

describe('the rest of the app', () => {
  it('reads its status facts from the table', async () => {
    expect(outboxOps(sql, T0)).toEqual({ signals: [], counters: { intents_open: 0, intents_sent_today: 0 } });
    outbox.add({ id: 'sent', kind: 'notice' }, { title: 'Sent' }, T0);
    await outbox.flush(T0);
    outbox.add({ id: 'stuck', kind: 'notice' }, { title: 'Stuck' }, T0);
    expect(outboxOps(sql, T0 + HOUR)).toEqual({ signals: [], counters: { intents_open: 1, intents_sent_today: 1 } });
    expect(outboxOps(sql, T0 + DAY).signals).toEqual([
      { code: 'notify_unsettled', metrics: { open: 1, failed: 0 }, since: T0 },
    ]);
    await outbox.flush(T0 + 7 * DAY);
    expect(outboxOps(sql, T0 + 8 * DAY)).toEqual({
      signals: [{ code: 'notify_unsettled', metrics: { open: 0, failed: 1 }, since: undefined }],
      counters: { intents_open: 0, intents_sent_today: 0 },
    });
    expect(outboxOps(sql, T0 + 15 * DAY).signals).toEqual([]);
  });

  it('keeps settled rows for 30 days and open ones until they end', async () => {
    outbox.add({ id: 'sent', kind: 'notice' }, { title: 'Sent' }, T0);
    await outbox.flush(T0);
    outbox.add({ id: 'open', kind: 'notice' }, { title: 'Open' }, T0);
    expect(pruneOutbox(sql, T0 + 30 * DAY - 1)).toBe(0);
    expect(pruneOutbox(sql, T0 + 30 * DAY)).toBe(1);
    expect(row('open', 'state')).toEqual({ state: 'open' });
  });

  it('sends nothing a restore brought back', async () => {
    outbox.add({ id: 'old', kind: 'notice' }, { title: 'Old' }, T0);
    expect(settleOutbox(sql, T0 + DAY)).toBe(1);
    await outbox.flush(T0 + DAY);
    expect(calls).toEqual([]);
    expect(row('old', 'state', 'last_code', 'payload')).toEqual({
      state: 'superseded',
      last_code: 'restored',
      payload: '',
    });
  });
});
