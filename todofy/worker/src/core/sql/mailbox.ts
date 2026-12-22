/** D1 statements of the Mail entry (runtime/mail.ts; proto/todofy/mail/v1/mail_service.proto). */
import { BRIEF_SOURCE_CHARS, NO_ACTION, NO_ACTION_ENDS, NO_ACTION_TRAILING } from '../mailbox.ts';
import { ACTIVE, REAL_MAIL, type Query } from './index.ts';

export const NATIVE_PENDING = 'imported = 0 AND triaged_at IS NULL';

function anyOf(terms: readonly string[]): string {
  if (terms.length === 1) return terms[0] ?? '';
  const half = Math.floor(terms.length / 2);
  return `(${anyOf(terms.slice(0, half))} OR ${anyOf(terms.slice(half))})`;
}

export function noAction(brief: string, summary: string): string {
  const ends = NO_ACTION_ENDS.replace('\n', '');
  const terms: string[] = [];
  for (const [column, anywhere] of [
    [brief, false],
    [summary, true],
  ] as const) {
    const text = `coalesce(${column},'')`;
    const trimmed = `rtrim(${text},'${NO_ACTION_TRAILING}')`;
    for (const phrase of NO_ACTION) terms.push(`${trimmed} GLOB '*${phrase}'`);
    if (anywhere) {
      for (const phrase of NO_ACTION) terms.push(`${text} GLOB '*${phrase}[${ends}' || char(10) || ']*'`);
    }
  }
  return anyOf(terms);
}

const ITEM_COLUMNS =
  's.event_id,s.created_at,s.subject,s.task_id,s.triaged_at,s.imported,s.brief,' +
  ` substr(s.summary,1,${BRIEF_SOURCE_CHARS}) AS head,s.summary<>'' AS has_summary,` +
  ' coalesce(e.created_at,s.created_at) AS received_at,' +
  ` NOT ${noAction('s.brief', 's.summary')} AS needs_action`;

export const NATIVE_ITEMS: Query = {
  sql:
    `SELECT ${ITEM_COLUMNS}` +
    ' FROM summaries s LEFT JOIN mail_events e ON e.source_id=? AND e.event_id=s.event_id' +
    ` WHERE s.${NATIVE_PENDING} AND (s.created_at,s.event_id)<(?,?)` +
    ' ORDER BY s.created_at DESC,s.event_id DESC LIMIT ?',
  indexName: 'summaries_pending',
};

export const NATIVE_ITEMS_NEEDING_ACTION: Query = {
  sql:
    `SELECT ${ITEM_COLUMNS}` +
    ' FROM summaries s LEFT JOIN mail_events e ON e.source_id=? AND e.event_id=s.event_id' +
    ` WHERE s.${NATIVE_PENDING} AND (s.created_at,s.event_id)<(?,?) AND NOT ${noAction('s.brief', 's.summary')}` +
    ' ORDER BY s.created_at DESC,s.event_id DESC LIMIT ?',
  indexName: 'summaries_pending',
};

export const ITEM: Query = {
  sql:
    `SELECT ${ITEM_COLUMNS},s.summary FROM summaries s LEFT JOIN mail_events e ON e.source_id=? AND e.event_id=s.event_id` +
    ' WHERE s.event_id=?',
  indexName: 'sqlite_autoindex_summaries_1',
};

/** The mail of a JSON array of event IDs, pending or not, without its summary. */
export const ITEMS_BY_ID: Query = {
  sql:
    `SELECT ${ITEM_COLUMNS}` +
    ' FROM summaries s LEFT JOIN mail_events e ON e.source_id=? AND e.event_id=s.event_id' +
    ' WHERE s.event_id IN (SELECT value FROM json_each(?))',
  indexName: 'sqlite_autoindex_summaries_1',
};

/** The mail received since a moment, by what its summary came to. */
export const DAY_COUNTS: Query = {
  sql:
    "SELECT count(*) AS received,coalesce(sum(state='complete'),0) AS summarized," +
    `coalesce(sum(state='failed_summary'),0) AS failed,coalesce(sum(${ACTIVE} AND state<>'failed_summary'),0) AS waiting` +
    ` FROM mail_events WHERE source_id=? AND created_at>=? AND ${REAL_MAIL}`,
  indexName: 'mail_events_recent',
};

/** How long each of those summaries took, and whether a task was made from the mail; newest first. */
export const DAY_SUMMARIES: Query = {
  sql:
    "SELECT s.created_at-e.created_at AS seconds,s.triaged_at IS NOT NULL AND s.task_id<>'' AS converted" +
    ' FROM mail_events e JOIN summaries s ON s.event_id=e.event_id' +
    ` WHERE e.source_id=? AND e.created_at>=? AND e.${REAL_MAIL} ORDER BY e.created_at DESC,e.event_id DESC LIMIT ?`,
  indexName: 'mail_events_recent',
};

export const NATIVE_COUNT: Query = {
  sql: `SELECT count(*) AS n FROM summaries INDEXED BY summaries_pending WHERE ${NATIVE_PENDING}`,
  indexName: 'summaries_pending',
};

export const NEEDS_ACTION_COUNT: Query = {
  sql:
    'SELECT count(*) AS n FROM summaries INDEXED BY summaries_pending' +
    ` WHERE ${NATIVE_PENDING} AND NOT ${noAction('brief', 'summary')}`,
  indexName: 'summaries_pending',
};

export const PENDING_BETWEEN: Query = {
  sql:
    'SELECT count(*) AS n FROM summaries INDEXED BY summaries_pending' +
    ` WHERE created_at > ? AND created_at <= ? AND ${NATIVE_PENDING}`,
  indexName: 'summaries_pending',
};

export const MARK_CONVERTED: Query = {
  sql: `UPDATE summaries SET task_id=?,triaged_at=? WHERE event_id=? AND task_id=? AND ${NATIVE_PENDING}`,
  indexName: 'sqlite_autoindex_summaries_1',
};

export const PENDING_EVENTS: Query = {
  sql: `SELECT event_id FROM summaries WHERE event_id IN (SELECT value FROM json_each(?)) AND ${NATIVE_PENDING}`,
  indexName: 'sqlite_autoindex_summaries_1',
};

export const DISMISS: Query = {
  sql: `UPDATE summaries SET triaged_at=? WHERE event_id IN (SELECT value FROM json_each(?)) AND ${NATIVE_PENDING}`,
  indexName: 'sqlite_autoindex_summaries_1',
};

export const FORGET_EVENTS: Query = {
  sql: `DELETE FROM summaries WHERE event_id IN (SELECT value FROM json_each(?)) AND ${NATIVE_PENDING}`,
  indexName: 'sqlite_autoindex_summaries_1',
};

export const EXISTING_EVENTS: Query = {
  sql: 'SELECT event_id FROM summaries WHERE event_id IN (SELECT value FROM json_each(?))',
  indexName: 'sqlite_autoindex_summaries_1',
};

export const READY_HEAD: Query = {
  sql: 'SELECT coalesce(max(id),0) AS id FROM event_transitions',
  indexName: 'rowid',
};

export const READY_PAGE: Query = {
  sql:
    'WITH scanned AS MATERIALIZED (' +
    ' SELECT id,event_id,to_state FROM event_transitions WHERE id > ? ORDER BY id LIMIT 50' +
    ') SELECT t.id,s.event_id,s.created_at FROM scanned t' +
    " LEFT JOIN summaries s ON s.event_id=t.event_id AND t.to_state='complete'" +
    ` AND s.${NATIVE_PENDING} ORDER BY t.id`,
  indexName: 'sqlite_autoindex_summaries_1',
  sortAllowed: true,
};
