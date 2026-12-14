/** Daily metrics (runtime/metrics.ts): the transition walk, the day's write and the owner API read. */
import type { Query } from './index.ts';

export const LAST_TRANSITION: Query = {
  sql: 'SELECT coalesce(max(id), 0) AS id FROM event_transitions',
  indexName: 'rowid',
};

export const CURSOR_ROW: Query = {
  sql: 'SELECT event_id, at FROM event_transitions WHERE id = ?',
  indexName: 'rowid',
};

export const TRANSITIONS_AFTER: Query = {
  sql:
    'SELECT t.id, t.event_id, t.at, t.from_state, t.to_state, e.created_at AS received_at, e.canary_run_id' +
    ' FROM event_transitions t LEFT JOIN mail_events e' +
    " ON (t.from_state IS NULL OR t.to_state = 'complete') AND e.source_id = ? AND e.event_id = t.event_id" +
    ' WHERE t.id > ? ORDER BY t.id LIMIT ?',
  indexName: 'sqlite_autoindex_mail_events_1',
};

export const WRITE_DAY: Query = {
  sql:
    'INSERT INTO daily_metrics (day, key, value) SELECT ?, key, value FROM json_each(?) WHERE true' +
    ' ON CONFLICT (day, key) DO UPDATE SET value = excluded.value',
  indexName: 'sqlite_autoindex_daily_metrics_1',
};

export const EXPIRE_DAYS: Query = {
  sql: 'DELETE FROM daily_metrics WHERE rowid IN (SELECT rowid FROM daily_metrics WHERE day < ? LIMIT ?)',
  indexName: 'sqlite_autoindex_daily_metrics_1',
};

export const DAYS: Query = {
  sql: 'SELECT day, key, value FROM daily_metrics WHERE day >= ? AND day <= ? ORDER BY day, key LIMIT ?',
  indexName: 'sqlite_autoindex_daily_metrics_1',
};
