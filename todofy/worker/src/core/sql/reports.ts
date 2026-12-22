/** Daily reports and the newsletter endpoints (runtime/reports.ts). */
import { CARRYOVER_MAX_ROWS } from '../carryover.ts';
import type { Query } from './index.ts';
import { NATIVE_PENDING, noAction } from './mailbox.ts';

export const REPORT_WINDOW: Query = {
  sql:
    'SELECT event_id, created_at, summary FROM summaries WHERE created_at > ? AND created_at <= ?' +
    ' ORDER BY created_at LIMIT ?',
  indexName: 'summaries_created',
};

export const CARRYOVER_CANDIDATES: Query = {
  sql:
    'SELECT event_id, created_at FROM summaries INDEXED BY summaries_pending' +
    ` WHERE created_at > ? AND created_at <= ? AND ${NATIVE_PENDING}` +
    ' ORDER BY created_at DESC, event_id DESC LIMIT ?',
  indexName: 'summaries_pending',
};

/** The newest list that has items; an unusable or empty report in between does not hide it. */
export const LAST_LIST: Query = {
  sql:
    "SELECT payload_json FROM daily_reports WHERE kind = 'recommendation' AND top_n = ? AND status = 'ok'" +
    ' ORDER BY day DESC LIMIT 1',
  indexName: 'sqlite_autoindex_daily_reports_1',
};

/**
 * The carried mails before the window. Mail the owner dismissed or made a task of is settled; mail that only left the
 * list by itself, because it asks for nothing, is not.
 */
export const CARRYOVER_SUMMARIES: Query = {
  sql:
    'SELECT event_id, substr(summary, 1, ?) AS summary, created_at FROM summaries' +
    ` WHERE event_id IN (${Array(CARRYOVER_MAX_ROWS).fill('?').join(', ')}) AND created_at <= ?` +
    ` AND (${NATIVE_PENDING} OR (task_id = '' AND ${noAction('brief', 'summary')}))`,
  indexName: 'sqlite_autoindex_summaries_1',
};

export const LATEST_REPORT: Query = {
  sql: 'SELECT payload_json, status, computed_at FROM daily_reports WHERE kind = ? AND top_n = ? ORDER BY day DESC LIMIT 1',
  indexName: 'sqlite_autoindex_daily_reports_1',
};

/** When the newest daily summary was made and from how much mail, without its text. */
export const LATEST_REPORT_TIME: Query = {
  sql: "SELECT computed_at, task_count FROM daily_reports WHERE kind = 'summary' AND top_n = 0 ORDER BY day DESC LIMIT 1",
  indexName: 'sqlite_autoindex_daily_reports_1',
};

export const AUTH_FAILURES_HOUR: Query = {
  sql: 'SELECT count FROM auth_failures WHERE hour = ?',
  indexName: 'sqlite_autoindex_auth_failures_1',
};

export const STORE_REPORT: Query = {
  sql:
    'INSERT INTO daily_reports (kind, top_n, day, status, payload_json, model, task_count,' +
    ' window_start, window_end, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)' +
    ' ON CONFLICT (kind, top_n, day) DO UPDATE SET status = excluded.status,' +
    ' payload_json = excluded.payload_json, model = excluded.model, task_count = excluded.task_count,' +
    ' window_start = excluded.window_start, window_end = excluded.window_end, computed_at = excluded.computed_at',
  indexName: 'sqlite_autoindex_daily_reports_1',
};

export const COUNT_AUTH_FAILURE: Query = {
  sql: 'INSERT INTO auth_failures (hour, count) VALUES (?, 1) ON CONFLICT (hour) DO UPDATE SET count = count + 1',
  indexName: 'sqlite_autoindex_auth_failures_1',
};
