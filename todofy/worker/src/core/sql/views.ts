/** Owner API reads (runtime/api.ts). Pages are keyset cursors on (created_at, event_id). */
import { ACTIVE, ATTENTION, DUE, REAL_MAIL, type Query } from './index.ts';

export const EVENT_SUMMARY =
  'event_id, state, last_error_code, attempt_count, task_id, created_at, updated_at, next_attempt_at, imported';

export const ATTENTION_PAGE: Query = {
  sql:
    `SELECT ${EVENT_SUMMARY} FROM mail_events` +
    ` WHERE source_id = ? AND ${ACTIVE} AND ${ATTENTION} AND ${REAL_MAIL} AND (created_at, event_id) > (?, ?)` +
    ' ORDER BY created_at, event_id LIMIT ?',
  indexName: 'mail_events_active',
};

export const ATTENTION_COUNT: Query = {
  sql: `SELECT count(*) AS n FROM mail_events WHERE source_id = ? AND ${ACTIVE} AND ${ATTENTION} AND ${REAL_MAIL}`,
  indexName: 'mail_events_by_state',
};

export const ACTIVE_COUNTS: Query = {
  sql: `SELECT state, count(*) AS n FROM mail_events WHERE source_id = ? AND ${ACTIVE} AND ${REAL_MAIL} GROUP BY state`,
  indexName: 'mail_events_by_state',
};

export const RECEIVED_SINCE: Query = {
  sql: `SELECT count(*) AS n FROM mail_events WHERE source_id = ? AND created_at > ? AND ${REAL_MAIL}`,
  indexName: 'mail_events_recent',
};

export const OLDEST_DUE: Query = {
  sql: `SELECT min(max(next_attempt_at, created_at)) AS at FROM mail_events WHERE ${DUE} AND next_attempt_at <= ? AND ${REAL_MAIL}`,
  indexName: 'mail_events_due',
};

/** Mail whose summary waits for the next UTC day: the day's share of the model budget was used. */
export const BUDGET_HELD: Query = {
  sql:
    `SELECT count(*) AS n FROM mail_events WHERE state = 'pending' AND next_attempt_at > ?` +
    ` AND last_error_code = 'llm_budget_exhausted' AND ${REAL_MAIL}`,
  indexName: 'mail_events_due',
};

export const RECENT_PAGE: Query = {
  sql:
    `SELECT ${EVENT_SUMMARY} FROM mail_events WHERE source_id = ? AND (created_at, event_id) < (?, ?)` +
    ` AND ${REAL_MAIL} ORDER BY created_at DESC, event_id DESC LIMIT ?`,
  indexName: 'mail_events_recent',
};

export const RECENT_PAGE_BY_STATE: Query = {
  sql:
    `SELECT ${EVENT_SUMMARY} FROM mail_events WHERE source_id = ? AND state = ? AND (created_at, event_id) < (?, ?)` +
    ` AND ${REAL_MAIL} ORDER BY created_at DESC, event_id DESC LIMIT ?`,
  indexName: 'mail_events_by_state',
};

export const TIMELINE: Query = {
  sql: 'SELECT at, from_state, to_state, error_code, actor FROM event_transitions WHERE event_id = ? ORDER BY at, id LIMIT ?',
  indexName: 'event_transitions_event',
};

export const SUMMARY_OF_EVENT: Query = {
  sql: 'SELECT * FROM summaries WHERE event_id = ?',
  indexName: 'sqlite_autoindex_summaries_1',
};

export const LEGACY_TEXT_READABLE: Query = {
  sql: 'SELECT 1 FROM legacy_mail_text WHERE event_id = ? AND (expires_at IS NULL OR expires_at > ?)',
  indexName: 'sqlite_autoindex_legacy_mail_text_1',
};

export const LEGACY_TEXT: Query = {
  sql: 'SELECT event_id, created_at, expires_at, text FROM legacy_mail_text WHERE event_id = ?',
  indexName: 'sqlite_autoindex_legacy_mail_text_1',
};
