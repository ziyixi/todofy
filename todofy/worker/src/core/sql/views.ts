/** Owner API reads (runtime/api.ts). Pages are keyset cursors on (created_at, event_id). */
import { BRIEF_SOURCE_CHARS } from '../mailbox.ts';
import { ACTIVE, ATTENTION, DUE, REAL_MAIL, type Query } from './index.ts';

const summaryOf = (value: string): string =>
  `(SELECT ${value} FROM summaries s WHERE s.event_id = mail_events.event_id)`;

/**
 * A page of events and which mail each one is: from its summary's row, or the stored mail while it has none. The task
 * a mail became stands in its summary's row too; an event has one of its own from when Todofy wrote tasks (until
 * 2026-10-21). The index is named: with a bound on each side of the time SQLite would leave the state's index for the
 * one by time.
 */
function eventPage(indexName: string, where: string, order: 'ASC' | 'DESC'): Query {
  return {
    sql:
      'SELECT event_id, state, last_error_code, attempt_count, created_at, updated_at, next_attempt_at, imported,' +
      ` coalesce(nullif(task_id, ''), ${summaryOf('s.task_id')}) AS task_id,` +
      ` coalesce(${summaryOf('s.subject')}, json_extract(payload, '$.message.subject')) AS subject,` +
      ` ${summaryOf('s.brief')} AS brief, ${summaryOf(`substr(s.summary, 1, ${BRIEF_SOURCE_CHARS})`)} AS head` +
      ` FROM mail_events INDEXED BY ${indexName}` +
      ` WHERE source_id = ? AND ${where} AND ${REAL_MAIL} ORDER BY created_at ${order}, event_id ${order} LIMIT ?`,
    indexName,
  };
}

export const ATTENTION_PAGE = eventPage(
  'mail_events_active',
  `${ACTIVE} AND ${ATTENTION} AND (created_at, event_id) > (?, ?) AND created_at < ?`,
  'ASC',
);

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

export const RECENT_PAGE = eventPage(
  'mail_events_recent',
  '(created_at, event_id) < (?, ?) AND created_at >= ?',
  'DESC',
);

export const RECENT_PAGE_BY_STATE = eventPage(
  'mail_events_by_state',
  'state = ? AND (created_at, event_id) < (?, ?) AND created_at >= ?',
  'DESC',
);

export const OLDEST_EVENT: Query = {
  sql: `SELECT created_at AS at FROM mail_events WHERE source_id = ? AND ${REAL_MAIL} ORDER BY created_at LIMIT 1`,
  indexName: 'mail_events_recent',
};

/** The events of a stretch of time with one UTC offset, by local day and state; `attention`: those that need the owner. */
export const EVENT_DAYS: Query = {
  sql:
    `SELECT strftime('%Y-%m-%d', created_at, 'unixepoch', ?) AS day, state, count(*) AS n,` +
    ` sum(${ACTIVE} AND ${ATTENTION}) AS attention` +
    ` FROM mail_events WHERE source_id = ? AND created_at >= ? AND created_at < ? AND ${REAL_MAIL}` +
    ' GROUP BY day, state ORDER BY day',
  indexName: 'mail_events_recent',
  sortAllowed: true,
};

/** The events of a short stretch by hour, counted from its start, and by state. */
export const EVENT_HOURS: Query = {
  sql:
    'SELECT CAST((created_at - ?) / 3600 AS INTEGER) AS hour, state, count(*) AS n FROM mail_events' +
    ` WHERE source_id = ? AND created_at >= ? AND created_at < ? AND ${REAL_MAIL}` +
    ' GROUP BY hour, state ORDER BY hour',
  indexName: 'mail_events_recent',
  sortAllowed: true,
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
