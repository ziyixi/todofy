/**
 * D1 reads of the daily backup (runtime/backup.ts): rowid keyset pages, never OFFSET.
 */

export interface BackupTable {
  readonly name: string;
  readonly columns: readonly string[];
  readonly key: readonly string[];
  readonly pageRows: number;
  readonly deferred?: string;
}

export const DEFERRED_ROWS = 8;

export const MAIL_EVENTS: BackupTable = {
  name: 'mail_events',
  columns: [
    'source_id',
    'event_id',
    'payload_hash',
    'payload',
    'state',
    'version',
    'summary',
    'summary_model',
    'todo_body',
    'todoist_request_id',
    'task_id',
    'attempt_count',
    'crashes',
    'next_attempt_at',
    'last_error_code',
    'imported',
    'created_at',
    'updated_at',
    'canary_run_id',
  ],
  key: ['source_id', 'event_id'],
  pageRows: 200,
  deferred: 'payload',
};

export const EVENT_TRANSITIONS: BackupTable = {
  name: 'event_transitions',
  columns: ['id', 'event_id', 'at', 'from_state', 'to_state', 'error_code', 'actor'],
  key: ['id'],
  pageRows: 500,
};

export const MAIL_REMINDERS: BackupTable = {
  name: 'mail_reminders',
  columns: [
    'day',
    'state',
    'task_id',
    'subject',
    'body',
    'attention_count',
    'attempts',
    'next_attempt_at',
    'last_error_code',
    'imported',
    'created_at',
    'updated_at',
    'ops_count',
    'ops_generated_at',
    'project_id',
  ],
  key: ['day'],
  pageRows: 500,
};

export const SUMMARIES: BackupTable = {
  name: 'summaries',
  columns: [
    'event_id',
    'created_at',
    'subject',
    'summary',
    'model',
    'task_id',
    'imported',
    'category_id',
    'triaged_at',
    'brief',
  ],
  key: ['event_id'],
  pageRows: 200,
};

export const DAILY_REPORTS: BackupTable = {
  name: 'daily_reports',
  columns: [
    'kind',
    'top_n',
    'day',
    'status',
    'payload_json',
    'model',
    'task_count',
    'window_start',
    'window_end',
    'computed_at',
    'error_code',
  ],
  key: ['kind', 'top_n', 'day'],
  pageRows: 50,
};

export const OWNER_ACTIONS: BackupTable = {
  name: 'owner_actions',
  columns: [
    'owner',
    'action_request_id',
    'kind',
    'event_id',
    'request_hash',
    'result_ref',
    'http_status',
    'created_at',
  ],
  key: ['owner', 'action_request_id'],
  pageRows: 200,
};

export const AUTH_FAILURES: BackupTable = {
  name: 'auth_failures',
  columns: ['hour', 'count'],
  key: ['hour'],
  pageRows: 500,
};

export const DAILY_METRICS: BackupTable = {
  name: 'daily_metrics',
  columns: ['day', 'key', 'value'],
  key: ['day', 'key'],
  pageRows: 500,
};

export const LEGACY_MAIL_TEXT: BackupTable = {
  name: 'legacy_mail_text',
  columns: ['event_id', 'created_at', 'text', 'expires_at'],
  key: ['event_id'],
  pageRows: 8,
};

export const MODEL_SETTINGS: BackupTable = {
  name: 'model_settings',
  columns: ['id', 'email_model', 'report_model', 'version'],
  key: ['id'],
  pageRows: 1,
};

const ALL_TABLES: readonly BackupTable[] = [
  MAIL_EVENTS,
  EVENT_TRANSITIONS,
  MAIL_REMINDERS,
  SUMMARIES,
  DAILY_REPORTS,
  OWNER_ACTIONS,
  AUTH_FAILURES,
  DAILY_METRICS,
  LEGACY_MAIL_TEXT,
  MODEL_SETTINGS,
];

export const TABLES: Readonly<Record<string, BackupTable>> = Object.fromEntries(
  ALL_TABLES.map((table) => [table.name, table]),
);

export const TABLE_LIST: readonly BackupTable[] = ALL_TABLES;

export const SCHEMA_VERSION = 'SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1';

export function maxRowid(table: BackupTable): string {
  return `SELECT max(rowid) AS n FROM ${table.name}`;
}

export function page(table: BackupTable): string {
  const columns = table.columns
    .map((column) => (column === table.deferred ? `${column} IS NOT NULL AS _deferred` : column))
    .join(', ');
  return `SELECT rowid AS _rid, ${columns} FROM ${table.name} WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?`;
}

export function deferred(table: BackupTable, count: number): string {
  return `SELECT rowid AS _rid, ${table.deferred ?? ''} AS value FROM ${table.name} WHERE rowid IN (${Array(count).fill('?').join(', ')})`;
}
