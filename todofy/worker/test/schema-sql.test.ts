/**
 * migrations/*.sql on host SQLite (D1 is SQLite): shape, vocabulary and query plans.
 *
 * Every Query exported under src/core/sql is discovered automatically and must use the index
 * it names, so runtime SQL cannot drift from what is tested here.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { storedBrief } from '../src/core/mailbox.ts';
import { ReportStatus } from '../src/core/report-schema.ts';
import { ACTIVE_STATES, type Query } from '../src/core/sql/index.ts';
import * as ledgerSql from '../src/core/sql/ledger.ts';
import * as mailboxSql from '../src/core/sql/mailbox.ts';
import * as metricsSql from '../src/core/sql/metrics.ts';
import * as reportsSql from '../src/core/sql/reports.ts';
import * as retentionSql from '../src/core/sql/retention.ts';
import * as viewsSql from '../src/core/sql/views.ts';
import { EventState, ReminderState, TERMINAL_STATES } from '../src/core/vocab.ts';
import { RETIRED_TABLES, ROW_REWRITES, LEDGER_RESTORE } from '../src/core/sql/restore.ts';
import { eventSummary } from '../src/runtime/api.ts';
import { BACKUP_TABLES } from '../src/runtime/backup.ts';
import { asStr } from '../src/runtime/util.ts';

const MIGRATIONS_DIR = resolve(import.meta.dirname, '../../migrations');
const MIGRATIONS = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => ({ name, sql: readFileSync(resolve(MIGRATIONS_DIR, name), 'utf8') }));

const SOURCE = 'mail-hero-personal';
const HASH = '0'.repeat(64);
/** What releases up to December 2026 kept as the brief of a mail over 48 KiB. */
const NOTICE = '正文较长：摘要只读取了前 49152 bytes，可能遗漏尾部内容。';
const INSERT_BOUND = /^INSERT INTO (\w+) \([^)]*\) (?:VALUES |SELECT .+ FROM json_each\(\?\))/;

const SQL_MODULES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  ledger: ledgerSql,
  mailbox: mailboxSql,
  metrics: metricsSql,
  reports: reportsSql,
  retention: retentionSql,
  views: viewsSql,
};

function isQuery(value: unknown): value is Query {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Query).sql === 'string' &&
    typeof (value as Query).indexName === 'string'
  );
}

function discoverQueries(): [string, Query][] {
  const found: [string, Query][] = [];
  for (const [modName, mod] of Object.entries(SQL_MODULES)) {
    for (const [name, value] of Object.entries(mod)) {
      if (isQuery(value)) found.push([`${modName}.${name}`, value]);
    }
  }
  return found;
}

const QUERIES = discoverQueries();

function openDb(migrations = MIGRATIONS): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  for (const migration of migrations) db.exec(migration.sql);
  return db;
}

function tables(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
    (row) => row.name,
  );
}

function tableSql(db: DatabaseSync, name: string): string {
  const row = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(name) as { sql: string } | undefined;
  if (!row) throw new Error(`missing sqlite_master object: ${name}`);
  return row.sql;
}

function checkValues(db: DatabaseSync, table: string, column: string): Set<string> {
  const match = new RegExp(`\\b${column} TEXT[^,]*?CHECK \\(${column} IN \\(([^)]*)\\)\\)`, 's').exec(
    tableSql(db, table),
  );
  if (!match?.[1]) throw new Error(`${table}.${column} has no IN-list CHECK`);
  return new Set([...match[1].matchAll(/'([^']*)'/g)].map((m) => m[1] ?? ''));
}

function insertEvent(
  db: DatabaseSync,
  eventId: string,
  state = 'pending',
  columns: Record<string, unknown> = {},
): void {
  const row: Record<string, unknown> = {
    source_id: SOURCE,
    event_id: eventId,
    payload_hash: HASH,
    state,
    created_at: 1,
    updated_at: 1,
    ...columns,
  };
  const keys = Object.keys(row);
  const placeholders = keys.map(() => '?').join(', ');
  const values = keys.map((k) => (row[k] ?? null) as string | number | null);
  db.prepare(`INSERT INTO mail_events (${keys.join(', ')}) VALUES (${placeholders})`).run(...values);
}

function insertSummary(db: DatabaseSync, eventId: string, columns: Record<string, string | null>): void {
  const row = { event_id: eventId, created_at: 1, subject: 's', summary: '合成。', model: 'm', ...columns };
  const names = Object.keys(row);
  db.prepare(`INSERT INTO summaries (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(
    ...Object.values(row),
  );
}

/** The newest event as the owner's list reads it. */
function listed(db: DatabaseSync): Record<string, unknown> {
  return db.prepare(viewsSql.RECENT_PAGE.sql).get(SOURCE, 2 ** 40, '', -1, 10) as Record<string, unknown>;
}

it('replays the exact post-backup model rewrite and skips only tables removed by shipped migrations', () => {
  const tablesOfCurrent = new Set<string>(BACKUP_TABLES.map((table) => table.name));
  const removed = MIGRATIONS.flatMap(({ name, sql }) =>
    [...sql.matchAll(/^DROP TABLE ([a-z][a-z0-9_]*);/gmu)]
      .filter((match) => !tablesOfCurrent.has(String(match[1])))
      .map((match) => [match[1], name]),
  );
  expect(RETIRED_TABLES).toEqual(Object.fromEntries(removed));
  for (const [name, statement] of Object.entries(ROW_REWRITES)) {
    const sql = MIGRATIONS.find((m) => m.name === name)
      ?.sql.replace(/^--.*$/gmu, '')
      .trim();
    expect(statement).toBe(sql);
    expect(LEDGER_RESTORE.finish?.({ schema_version: '0016_model_settings.sql', tables: [] })).toEqual([statement]);
    expect(LEDGER_RESTORE.finish?.({ schema_version: name, tables: [] })).toEqual([]);
    const fixture = openDb();
    try {
      fixture.exec("INSERT INTO model_settings VALUES (1,'models/sol-6-1','models/gemini-report',7)");
      fixture.exec(statement);
      fixture.exec(statement);
      expect(fixture.prepare('SELECT * FROM model_settings').get()).toEqual({
        id: 1,
        email_model: 'gpt-6.1-sol',
        report_model: 'gemini-3.8-flash',
        version: 7,
      });
    } finally {
      fixture.close();
    }
  }
});

describe('migrations and query plans', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = openDb();
  });

  afterEach(() => {
    db.close();
  });

  it('keeps the first task when two conversions read the same pending mail', () => {
    insertSummary(db, 'ready', { task_id: '' });
    const convert = db.prepare(mailboxSql.MARK_CONVERTED.sql);
    expect(convert.run('task-1', 10, 'ready', '').changes).toBe(1);
    expect(convert.run('task-2', 20, 'ready', '').changes).toBe(0);
    expect(db.prepare('SELECT task_id, triaged_at FROM summaries').get()).toEqual({
      task_id: 'task-1',
      triaged_at: 10,
    });
  });

  it('discovers all core SQL queries', () => {
    expect(QUERIES.length).toBeGreaterThanOrEqual(28);
  });

  it.each(MIGRATIONS)('migration $name has only D1-accepted statements', ({ sql }) => {
    const code = sql.replace(/--[^\n]*/g, '');
    expect(code).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|PRAGMA|ATTACH|VACUUM)\b/i);
    const encoder = new TextEncoder();
    const maxBytes = Math.max(...code.split(';').map((stmt) => encoder.encode(stmt).byteLength));
    expect(maxBytes).toBeLessThan(100_000);
  });

  it('creates exactly the planned indexes', () => {
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    expect(new Set(rows.map((r) => r.name))).toEqual(
      new Set([
        'mail_events_due',
        'mail_events_recent',
        'mail_events_by_state',
        'mail_events_active',
        'event_transitions_event',
        'mail_reminders_sending',
        'summaries_created',
        'daily_reports_day',
        'owner_actions_created',
        'legacy_mail_text_expires',
        'legacy_mail_text_created',
        'summaries_pending',
      ]),
    );
  });

  it('backs up every column of every table, by its primary key', () => {
    const columns = (table: string) =>
      db.prepare('SELECT name, pk FROM pragma_table_info(?)').all(table) as { name: string; pk: number }[];
    const schema = tables(db)
      .filter((name) => !name.startsWith('sqlite_'))
      .map((name) => {
        const info = columns(name);
        const key = info.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk);
        return { name, columns: info.map((column) => column.name), key: key.map((column) => column.name) };
      });
    const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : 1);
    const backedUp = BACKUP_TABLES.map(({ name, columns, key }) => ({ name, columns, key }));
    expect(backedUp.sort(byName)).toEqual(schema.sort(byName));
  });

  it('matches CHECK constraints to vocab and active/terminal states', () => {
    const states = new Set<string>(Object.values(EventState));
    expect(checkValues(db, 'mail_events', 'state')).toEqual(states);
    expect(checkValues(db, 'event_transitions', 'from_state')).toEqual(states);
    expect(checkValues(db, 'event_transitions', 'to_state')).toEqual(states);
    expect(checkValues(db, 'mail_reminders', 'state')).toEqual(new Set<string>(Object.values(ReminderState)));
    expect(checkValues(db, 'daily_reports', 'status')).toEqual(new Set<string>(Object.values(ReportStatus)));
    const where = tableSql(db, 'mail_events_active').split('WHERE')[1] ?? '';
    expect([...where.matchAll(/'([^']*)'/g)].map((m) => m[1])).toEqual([...ACTIVE_STATES]);
    const payloadRule = /payload IS NULL OR state NOT IN \(([^)]*)\)/.exec(tableSql(db, 'mail_events'));
    expect(new Set([...(payloadRule?.[1] ?? '').matchAll(/'([^']*)'/g)].map((m) => m[1]))).toEqual(TERMINAL_STATES);
  });

  it('orders NEXT_DUE fresh newest first and budget-deferred last', () => {
    insertEvent(db, 'deferred-new', 'pending', {
      created_at: 40,
      next_attempt_at: 0,
      last_error_code: 'llm_budget_exhausted',
    });
    insertEvent(db, 'retrying-old', 'pending', {
      created_at: 10,
      next_attempt_at: 0,
      last_error_code: 'summary_failed',
    });
    insertEvent(db, 'fresh-new', 'pending', { created_at: 30, next_attempt_at: 0 });
    insertEvent(db, 'fresh-old', 'pending', { created_at: 20, next_attempt_at: 0 });
    insertEvent(db, 'not-yet', 'pending', { created_at: 50, next_attempt_at: 99 });
    const order: string[] = [];
    for (;;) {
      const row = db.prepare(ledgerSql.NEXT_DUE.sql).get(5) as { event_id: string } | undefined;
      if (!row) break;
      order.push(row.event_id);
      db.prepare("UPDATE mail_events SET state = 'complete' WHERE event_id = ?").run(row.event_id);
    }
    expect(order).toEqual(['fresh-new', 'fresh-old', 'retrying-old', 'deferred-new']);
  });

  it('counts mail held for the next day by the budget, not mail that waits for a retry or is due', () => {
    const held = { next_attempt_at: 99, last_error_code: 'llm_budget_exhausted' };
    insertEvent(db, 'held-a', 'pending', { created_at: 10, ...held });
    insertEvent(db, 'held-b', 'pending', { created_at: 20, ...held });
    insertEvent(db, 'due-again', 'pending', { created_at: 30, ...held, next_attempt_at: 40 });
    insertEvent(db, 'retrying', 'pending', { created_at: 40, ...held, last_error_code: 'summary_failed' });
    insertEvent(db, 'done', 'complete', { created_at: 50, ...held });
    expect(db.prepare(viewsSql.BUDGET_HELD.sql).get(50)).toEqual({ n: 2 });
  });

  it('excludes canary events from listings and counts', () => {
    const now = 100_000;
    const cutoff = now - 6 * 3600;
    for (const [prefix, run] of [
      ['real', null],
      ['canary', 'canary-1'],
    ] as const) {
      insertEvent(db, `${prefix}-failed`, 'failed_summary', { payload: '{}', created_at: now, canary_run_id: run });
      insertEvent(db, `${prefix}-old`, 'pending', { payload: '{}', created_at: cutoff - 1, canary_run_id: run });
      insertEvent(db, `${prefix}-done`, 'complete', { created_at: now, canary_run_id: run });
    }
    const attention = db.prepare(viewsSql.ATTENTION_PAGE.sql).all(SOURCE, cutoff, -1, '', 2 ** 52, 10) as {
      event_id: string;
    }[];
    const recent = db.prepare(viewsSql.RECENT_PAGE.sql).all(SOURCE, 2 ** 52, '', -1, 10) as { event_id: string }[];
    const byState = db.prepare(viewsSql.RECENT_PAGE_BY_STATE.sql).all(SOURCE, 'complete', 2 ** 52, '', -1, 10) as {
      event_id: string;
    }[];
    for (const rows of [attention, recent, byState]) {
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.event_id.startsWith('real-'))).toBe(true);
    }
    expect((db.prepare(viewsSql.ATTENTION_COUNT.sql).get(SOURCE, cutoff) as { n: number }).n).toBe(2);
    expect((db.prepare(viewsSql.RECEIVED_SINCE.sql).get(SOURCE, 0) as { n: number }).n).toBe(3);
    expect(db.prepare(viewsSql.OLDEST_EVENT.sql).get(SOURCE)).toEqual({ at: cutoff - 1 });
    expect(db.prepare(viewsSql.EVENT_DAYS.sql).all('+0 seconds', cutoff, SOURCE, 0, 2 ** 40)).toEqual([
      { day: '1970-01-01', state: 'pending', n: 1, attention: 1 },
      { day: '1970-01-02', state: 'complete', n: 1, attention: 0 },
      { day: '1970-01-02', state: 'failed_summary', n: 1, attention: 1 },
    ]);
  });

  it('counts an event on the day its receipt fell on in the zone, and not outside the range', () => {
    insertEvent(db, 'late', 'complete', { created_at: 86_400 - 60 });
    insertEvent(db, 'early', 'complete', { created_at: 86_400 + 60 });
    const days = (offset: string, from: number): unknown[] =>
      db.prepare(viewsSql.EVENT_DAYS.sql).all(offset, 0, SOURCE, from, 2 * 86_400);
    expect(days('+0 seconds', 0)).toMatchObject([
      { day: '1970-01-01', n: 1 },
      { day: '1970-01-02', n: 1 },
    ]);
    expect(days('-28800 seconds', 0)).toMatchObject([{ day: '1970-01-01', n: 2 }]);
    expect(days('+0 seconds', 86_400)).toMatchObject([{ day: '1970-01-02', n: 1 }]);
  });

  it('counts the hours from the start of the stretch, by state', () => {
    const start = 86_400 + 1800;
    for (const [id, state, at] of [
      ['before', 'complete', start - 1],
      ['first', 'complete', start],
      ['same', 'pending', start + 3599],
      ['next', 'complete', start + 3600],
      ['after', 'complete', start + 7200],
    ] as const)
      insertEvent(db, id, state, { created_at: at });
    expect(db.prepare(viewsSql.EVENT_HOURS.sql).all(start, SOURCE, start, start + 7200)).toEqual([
      { hour: 0, state: 'complete', n: 1 },
      { hour: 0, state: 'pending', n: 1 },
      { hour: 1, state: 'complete', n: 1 },
    ]);
  });

  it("names a listed letter by its summary, and by the mail's own subject before there is one", () => {
    insertEvent(db, 'raw', 'pending', { created_at: 1, payload: '{"message":{"subject":"The letter itself"}}' });
    const row = db.prepare(viewsSql.RECENT_PAGE.sql).get(SOURCE, 2 ** 52, '', -1, 10);
    expect(row).toMatchObject({ event_id: 'raw', subject: 'The letter itself', brief: null });
  });

  it.each([
    ['whose brief is a notice', NOTICE, `${NOTICE}\n\n账单已经寄出。请在周五前付款。`],
    ['that never had a brief', null, '账单已经寄出。请在周五前付款。'],
  ])('the event list and the Mail entry say the same of an older mail %s', (_name, brief, summary) => {
    insertEvent(db, 'old', 'complete');
    insertSummary(db, 'old', { brief, summary });
    const mail = db.prepare(mailboxSql.ITEM.sql).get(SOURCE, 'old') as Record<string, unknown>;
    expect(storedBrief(asStr(mail['brief']), asStr(mail['head']))).toBe('账单已经寄出。');
    expect(eventSummary(listed(db), 300).brief).toBe('账单已经寄出。');
  });

  it("answers the task a mail became, and keeps an event's own", () => {
    insertEvent(db, 'mail', 'complete');
    insertSummary(db, 'mail', { task_id: 'task-1' });
    expect(eventSummary(listed(db), 300).task_id).toBe('task-1');
    db.exec("UPDATE mail_events SET task_id = 'task-0'");
    expect(eventSummary(listed(db), 300).task_id).toBe('task-0');
  });

  it.each(QUERIES)('query %s uses its declared index', (name, query) => {
    const paramCount = (query.sql.match(/\?/g) ?? []).length;
    const planRows = db.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...Array<null>(paramCount).fill(null)) as {
      detail: string;
    }[];
    const plan = planRows.map((row) => row.detail);
    if (query.indexName === 'rowid') {
      expect(plan.length).toBeGreaterThan(0);
      expect(plan.every((step) => step.startsWith('SEARCH') && !step.includes('INDEX'))).toBe(true);
      return;
    }
    const insert = INSERT_BOUND.exec(query.sql);
    if (insert?.[1]) {
      expect(plan.every((step) => step.startsWith('SCAN json_each VIRTUAL TABLE'))).toBe(true);
      const unique = new Set(
        (db.prepare(`PRAGMA index_list(${insert[1]})`).all() as { name: string; unique: number }[])
          .filter((idx) => idx.unique)
          .map((idx) => idx.name),
      );
      expect(unique.has(query.indexName)).toBe(true);
      return;
    }
    const partial = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE sql LIKE '%INDEX%WHERE%'").all() as { name: string }[]).map(
        (r) => r.name,
      ),
    );
    expect(plan.some((step) => new RegExp(`\\bINDEX ${query.indexName}\\b`).test(step))).toBe(true);
    const bound = new Set([...query.sql.matchAll(/FROM json_each\(\?\) AS (\w+)/g)].map((m) => m[1] ?? ''));
    for (const step of plan) {
      const used = /INDEX (\w+)/.exec(step);
      let bounded =
        (used?.[1] !== undefined && partial.has(used[1])) ||
        [...bound].some((alias) => step.startsWith(`SCAN ${alias} VIRTUAL TABLE`));
      if (name === 'mailbox.READY_PAGE' && step === 'SCAN t') {
        expect(plan).toContain('MATERIALIZE scanned');
        expect(query.sql).toContain('ORDER BY id LIMIT 50');
        expect(plan.some((row) => row.includes('SEARCH event_transitions USING INTEGER PRIMARY KEY'))).toBe(true);
        bounded = true;
      }
      if (
        (step.startsWith('SCAN') && step !== 'SCAN CONSTANT ROW' && !step.startsWith('SCAN json_each')) ||
        (step.endsWith('(source_id=?)') && !query.sql.includes('LIMIT'))
      ) {
        expect(bounded).toBe(true);
      }
    }
    if (!query.sortAllowed) {
      expect(plan.some((step) => step.includes('TEMP B-TREE'))).toBe(false);
    }
  });
});

describe('migrations 0014 and 0015, which drop tables', () => {
  const at = (name: string): number => MIGRATIONS.findIndex((migration) => migration.name === name);
  const RETIRE = at('0014_retire_task_writes.sql');
  const DROP_COPIED = at('0015_drop_copied_stores.sql');
  const DROPPED = ['gtd_snapshot_tasks', 'gtd_snapshots', 'task_intent_tasks', 'task_intents'];
  let db: DatabaseSync;

  beforeEach(() => {
    db = openDb(MIGRATIONS.slice(0, RETIRE));
  });

  afterEach(() => {
    db.close();
  });

  const run = (index: number): void => {
    db.exec(MIGRATIONS[index]?.sql ?? 'missing migration');
  };
  const insertIntent = (state: string): void => {
    db.exec(
      'INSERT INTO task_intents (source, intent_id, payload_sha256, mode, tasks_total, state, created_at, updated_at)' +
        ` VALUES ('watch', 'i1', '${HASH}', 'subtasks', 1, '${state}', 1, 1)`,
    );
  };
  const insertTask = (state: string, taskId = 'NULL'): void => {
    db.exec(
      'INSERT INTO task_intent_tasks (source, intent_id, n, request_id, state, todoist_id, started_at, updated_at)' +
        ` VALUES ('watch', 'i1', 0, '${'0'.repeat(36)}', '${state}', ${taskId}, 1, 1)`,
    );
  };

  it.each([
    ['a summarized mail', 'mail', 'summarized'],
    ['a mail with an unknown task', 'mail', 'todo_unknown'],
    ['a pending intent', 'intent', 'pending'],
    ['an intent task with an unknown outcome', 'task', 'unknown'],
  ] as const)('0014 drops nothing while %s waits, and applies once it is settled', (_name, row, state) => {
    if (row === 'mail') insertEvent(db, 'e1', state);
    else if (row === 'intent') insertIntent(state);
    else insertTask(state);
    expect(() => {
      run(RETIRE);
    }).toThrow(/CHECK constraint failed/);
    expect(tables(db)).toEqual(expect.arrayContaining(DROPPED));
    db.exec(
      "UPDATE mail_events SET state = 'ignored'; UPDATE task_intents SET state = 'failed';" +
        " UPDATE task_intent_tasks SET state = 'failed'",
    );
    run(RETIRE);
    expect(tables(db).filter((name) => [...DROPPED, '_release_guard'].includes(name))).toEqual([]);
  });

  it('0014 passes finished rows and 0015 keeps the mails and reminders', () => {
    insertEvent(db, 'e1', 'complete');
    insertIntent('failed');
    insertTask('created', "'t1'");
    db.exec(
      'INSERT INTO mail_reminders (day, state, attention_count, created_at, updated_at)' +
        " VALUES ('2026-10-20', 'created', 1, 1, 1)",
    );
    expect(DROP_COPIED).toBe(RETIRE + 1);
    run(RETIRE);
    run(DROP_COPIED);
    expect(db.prepare('SELECT state FROM mail_events').all()).toEqual([{ state: 'complete' }]);
    expect(db.prepare('SELECT day FROM mail_reminders').all()).toEqual([{ day: '2026-10-20' }]);
  });
});
