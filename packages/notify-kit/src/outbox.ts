/**
 * The outbox of an app's reminders: rows in the app's own SQLite, each a task Tasks must create once.
 *
 * `add` freezes the request, with a random request_id, in the transaction that records why it is sent, so a reminder
 * is never lost; its row ID is the app's name for the reason, and a second `add` under it changes nothing. `flush`
 * sends what is due with the frozen bytes: TaskInbox answers a repeated request_id with its first answer, so a lost
 * answer never makes a second task. Every outcome is a row's state and code, counted in ops-v1 (`outboxOps`); logs
 * carry row IDs, kinds, counts and codes only.
 *
 * The table and its states keep the names Watch stored them under: `intents`, and `recorded` for a created task.
 */
import type { CreateInboxTaskRequest } from '@ziyixi/proto/tasks/inbox/v1/task_inbox_wire';
import { within } from '@ziyixi/worker-kit/dependency';
import { DAY, freezeTask, outcomeOf, type NewTask, type TaskInbox } from './task.ts';

/** Calls one `flush` makes to Tasks (each a service binding call). */
const SENDS_PER_FLUSH = 3;
/** How long one call is waited for, so that a silent Tasks never holds the app's alarm; then as after a lost answer. */
const SEND_WAIT_MS = 10_000;
/** A task still not created this long after it was added is given up (counted in ops-v1). */
const GIVE_UP_MS = 7 * DAY;
/** Settled rows (their IDs, states and codes; the request is cleared once it is settled) are kept this long. */
const KEPT_MS = 30 * DAY;
/** `notify_unsettled`: a task still not created this long after it was added, or one given up or refused this recently. */
const UNSETTLED_MS = DAY;
const FAILED_WINDOW_MS = 7 * DAY;

/** A value a statement binds. */
export type SqlValue = string | number | null;

/** The app's SQLite: every row of a statement, and the rows a write wrote. */
export interface OutboxSql {
  all(query: string, ...params: SqlValue[]): readonly Record<string, unknown>[];
  run(query: string, ...params: SqlValue[]): number;
}

/**
 * The outbox's table and indexes, for the app's own migration. `state`: open (not created yet: sent again), then
 * recorded (Tasks created it), refused, expired (given up) or superseded (never sent: another reminder took it over, or
 * a restore settled it). `payload` is the request's wire JSON and `event_ids` the app's records it reports, both kept
 * while open and cleared at the end; `known_unrecorded` is 1 while every answer said nothing was created (0 after a
 * lost answer); `recorded_at` is when it was created.
 */
export const OUTBOX_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS intents (
    intent_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    day TEXT NOT NULL,
    payload TEXT NOT NULL,
    events INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open', 'recorded', 'refused', 'expired', 'superseded')),
    event_ids TEXT NOT NULL DEFAULT '[]',
    known_unrecorded INTEGER NOT NULL DEFAULT 1,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL,
    last_code TEXT,
    recorded_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // The due work (state, next_at), what ended in a window (state, updated_at), what was created today.
  `CREATE INDEX IF NOT EXISTS intents_state ON intents (state, next_at)`,
  `CREATE INDEX IF NOT EXISTS intents_settled ON intents (state, updated_at)`,
  `CREATE INDEX IF NOT EXISTS intents_recorded ON intents (recorded_at) WHERE recorded_at IS NOT NULL`,
];

/** The one row of an aggregate, typed as its query's columns. */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the row type is the caller's statement
function one<T extends Record<string, unknown>>(sql: OutboxSql, query: string, ...params: SqlValue[]): T {
  const [row] = sql.all(query, ...params);
  if (row === undefined) throw new Error('an aggregate answers one row');
  return row as T;
}

/** The start of the UTC day of `now`. */
function dayStart(now: number): number {
  return Math.floor(now / DAY) * DAY;
}

function createdToday(sql: OutboxSql, now: number): number {
  return one<{ n: number }>(sql, `SELECT count(*) AS n FROM intents WHERE recorded_at >= ?`, dayStart(now)).n;
}

/** An open row Tasks surely never created, and the app's records it reports. */
export interface UnsentTask {
  readonly id: string;
  readonly refs: readonly number[];
}

interface DueRow {
  readonly intent_id: string;
  readonly kind: string;
  readonly payload: string;
  readonly events: number;
  readonly attempts: number;
}

export class TaskOutbox {
  private readonly sql: OutboxSql;
  private readonly tasks: TaskInbox;
  private readonly first: string;

  /** `first`: the kind that is sent before every other one that is due. */
  constructor(sql: OutboxSql, tasks: TaskInbox, { first = '' }: { readonly first?: string } = {}) {
    this.sql = sql;
    this.tasks = tasks;
    this.first = first;
  }

  /**
   * Adds a reminder, sent by the next `flush`; false when TaskInbox would refuse it (nothing is added). `id` names the
   * reason (`digest-2026-10-01`): while its row is kept (30 days), adding it again changes nothing. `refs` are the
   * app's own records it reports. Run it in the transaction that records the reason.
   */
  add(
    { id, kind }: { readonly id: string; readonly kind: string },
    task: NewTask,
    now: number,
    refs: readonly number[] = [],
  ): boolean {
    const payload = freezeTask({ request_id: crypto.randomUUID(), ...task });
    if (payload === null) {
      console.log(JSON.stringify({ event: 'task_refused_locally', kind, intent: id, events: refs.length }));
      return false;
    }
    this.sql.run(
      `INSERT OR IGNORE INTO intents (intent_id, kind, day, payload, event_ids, events, state, attempts, next_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', 0, ?, ?, ?)`,
      id,
      kind,
      new Date(now).toISOString().slice(0, 10),
      payload,
      JSON.stringify(refs),
      refs.length,
      now,
      now,
      now,
    );
    return true;
  }

  /**
   * The tasks of this app that are taken or may be taken today, for a budget of its own (TaskInbox takes 20 a day): the
   * rows still open (of any day: each is created on the day it goes through, which a failure can push to today) and
   * those created this UTC day. Two indexed counts.
   */
  slotsTaken(now: number): number {
    const open = one<{ n: number }>(this.sql, `SELECT count(*) AS n FROM intents WHERE state = 'open'`).n;
    return open + createdToday(this.sql, now);
  }

  /**
   * The open rows Tasks surely never created (never sent, or every answer was daily_limit), which another reminder may
   * take over (`supersede`). A row whose answer was lost may have its task already and is not among them.
   */
  unsent(): UnsentTask[] {
    return this.sql
      .all(`SELECT intent_id, event_ids FROM intents WHERE state = 'open' AND known_unrecorded = 1 ORDER BY intent_id`)
      .map((row) => ({ id: row.intent_id as string, refs: JSON.parse(row.event_ids as string) as number[] }));
  }

  /** Ends open rows unsent: the reminder `by` says what they said. */
  supersede(rows: readonly UnsentTask[], by: string, now: number): void {
    for (const { id } of rows)
      this.sql.run(
        `UPDATE intents SET state = 'superseded', payload = '', event_ids = '[]', last_code = ?, updated_at = ? WHERE intent_id = ? AND state = 'open'`,
        by,
        now,
        id,
      );
  }

  /** Sends what is due: outside a transaction, in an alarm. A failure is a row's next attempt, never an exception. */
  async flush(now: number): Promise<void> {
    this.sql.run(
      `UPDATE intents SET state = 'expired', payload = '', last_code = 'gave_up', updated_at = ? WHERE state = 'open' AND created_at <= ?`,
      now,
      now - GIVE_UP_MS,
    );
    const due = this.sql.all(
      `SELECT intent_id, kind, payload, events, attempts FROM intents
       WHERE state = 'open' AND next_at <= ? ORDER BY kind = ? DESC, next_at, intent_id LIMIT ?`,
      now,
      this.first,
      SENDS_PER_FLUSH,
    ) as unknown as readonly DueRow[];
    for (const row of due) await this.send(row, now);
  }

  /** When a row is next due (the alarm's time), or null without an open one. */
  nextAt(): number | null {
    return one<{ at: number | null }>(this.sql, `SELECT min(next_at) AS at FROM intents WHERE state = 'open'`).at;
  }

  /** One call for a due row, with its frozen request. */
  private async send(row: DueRow, now: number): Promise<void> {
    const attempts = row.attempts + 1;
    let result: { answer: unknown } | { error: unknown };
    try {
      const sent = this.tasks.createInboxTask(JSON.parse(row.payload) as CreateInboxTaskRequest);
      result = { answer: await within('Tasks', SEND_WAIT_MS, sent) };
    } catch (error) {
      result = { error };
    }
    const outcome = outcomeOf(result, attempts, now);
    if (outcome.kind === 'retry') {
      // Still open; once an answer may have created the task no other reminder takes it over.
      this.sql.run(
        `UPDATE intents SET attempts = ?, next_at = ?, last_code = ?, known_unrecorded = known_unrecorded * ?, updated_at = ?
         WHERE intent_id = ? AND state = 'open'`,
        attempts,
        now + outcome.afterMs,
        outcome.code,
        outcome.unrecorded ? 1 : 0,
        now,
        row.intent_id,
      );
    } else {
      // The task exists (or will never be created): its text leaves this table.
      this.sql.run(
        `UPDATE intents SET state = ?, payload = '', event_ids = '[]', attempts = ?, last_code = ?,
           recorded_at = CASE WHEN ? THEN ? ELSE recorded_at END, updated_at = ? WHERE intent_id = ? AND state = 'open'`,
        outcome.kind === 'done' ? 'recorded' : 'refused',
        attempts,
        outcome.code,
        outcome.kind === 'done' ? 1 : 0,
        now,
        now,
        row.intent_id,
      );
    }
    // IDs, kinds, counts and codes only.
    console.log(
      JSON.stringify({
        event: 'task',
        intent: row.intent_id,
        kind: row.kind,
        events: row.events,
        attempts,
        outcome: outcome.kind,
        code: outcome.code,
      }),
    );
  }
}

/** What the outbox adds to an app's ops-v1 status. */
export interface OutboxOps {
  /** A warning: tasks open for more than a day (since the oldest was added), and those that ended badly in a week. */
  readonly signals: readonly {
    readonly code: 'notify_unsettled';
    readonly metrics: { readonly open: number; readonly failed: number };
    readonly since: number | undefined;
  }[];
  /** The tasks not created yet, and those created this UTC day. */
  readonly counters: { readonly intents_open: number; readonly intents_sent_today: number };
}

/** The outbox's signal and counters, by three indexed reads; needs no binding, so a status reads it without one. */
export function outboxOps(sql: OutboxSql, now: number): OutboxOps {
  const open = one<{ all: number; stuck: number | null; since: number | null }>(
    sql,
    `SELECT
       count(*) AS "all",
       sum(created_at <= ?) AS stuck,
       min(CASE WHEN created_at <= ? THEN created_at END) AS since
     FROM intents WHERE state = 'open'`,
    now - UNSETTLED_MS,
    now - UNSETTLED_MS,
  );
  const failed = one<{ n: number }>(
    sql,
    `SELECT count(*) AS n FROM intents WHERE state IN ('refused', 'expired') AND updated_at >= ?`,
    now - FAILED_WINDOW_MS,
  ).n;
  const stuck = open.stuck ?? 0;
  return {
    signals:
      stuck + failed > 0
        ? [{ code: 'notify_unsettled', metrics: { open: stuck, failed }, since: open.since ?? undefined }]
        : [],
    counters: { intents_open: open.all, intents_sent_today: createdToday(sql, now) },
  };
}

/** Deletes settled rows past their 30 days, in the app's own retention pass; the rows it wrote. */
export function pruneOutbox(sql: OutboxSql, now: number): number {
  return sql.run(`DELETE FROM intents WHERE created_at <= ? AND state <> 'open'`, now - KEPT_MS);
}

/** Ends every open row unsent, in the last step of a restore: a backup's reminders are old news. The rows it wrote. */
export function settleOutbox(sql: OutboxSql, now: number): number {
  return sql.run(
    `UPDATE intents SET state = 'superseded', payload = '', event_ids = '[]', last_code = 'restored', updated_at = ? WHERE state = 'open'`,
    now,
  );
}
