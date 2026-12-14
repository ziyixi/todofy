/** Ledger writes and scheduler reads (runtime/ledger.ts, runtime/coordinator.ts). */
import { Code, EventState, MODEL_FAILURE_CODES } from '../vocab.ts';
import { DUE, REAL_MAIL, sqlList, type Query } from './index.ts';

export const EVENT: Query = {
  sql: 'SELECT * FROM mail_events WHERE source_id = ? AND event_id = ?',
  indexName: 'sqlite_autoindex_mail_events_1',
};

export const INGEST: Query = {
  sql:
    'INSERT INTO mail_events' +
    ' (source_id, event_id, payload_hash, payload, state, next_attempt_at, created_at, updated_at, canary_run_id)' +
    " VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?) ON CONFLICT DO NOTHING",
  indexName: 'sqlite_autoindex_mail_events_1',
};

export const ARRIVAL: Query = {
  sql:
    'INSERT INTO event_transitions (event_id, at, from_state, to_state, error_code, actor)' +
    " SELECT event_id, ?, NULL, 'pending', '', 'worker' FROM mail_events" +
    ' WHERE source_id = ? AND event_id = ? AND changes() = 1',
  indexName: 'sqlite_autoindex_mail_events_1',
};

export const INGEST_HASH: Query = {
  sql: 'SELECT payload_hash FROM mail_events WHERE source_id = ? AND event_id = ?',
  indexName: 'sqlite_autoindex_mail_events_1',
};

export const STATE_CAS: Query = {
  sql:
    'UPDATE mail_events SET state = ?, version = version + 1, updated_at = ?,' +
    ' payload = iif(?, NULL, payload),' +
    ' summary = coalesce(?, summary), summary_model = coalesce(?, summary_model),' +
    ' todo_body = coalesce(?, todo_body), todoist_request_id = coalesce(?, todoist_request_id),' +
    ' task_id = coalesce(?, task_id), attempt_count = coalesce(?, attempt_count),' +
    ' crashes = coalesce(?, crashes), next_attempt_at = coalesce(?, next_attempt_at),' +
    ' last_error_code = coalesce(?, last_error_code)' +
    ' WHERE source_id = ? AND event_id = ? AND state = ? AND version = ?',
  indexName: 'sqlite_autoindex_mail_events_1',
};

export const TRANSITION: Query = {
  sql:
    'INSERT INTO event_transitions (event_id, at, from_state, to_state, error_code, actor)' +
    ' SELECT event_id, ?, ?, ?, ?, ? FROM mail_events' +
    ' WHERE source_id = ? AND event_id = ? AND version = ? AND changes() = 1',
  indexName: 'sqlite_autoindex_mail_events_1',
};

export const COMPLETE_SUMMARY: Query = {
  sql:
    'INSERT INTO summaries (event_id, created_at, subject, summary, model, brief)' +
    ' SELECT event_id, ?, ?, ?, ?, ? FROM mail_events' +
    " WHERE source_id = ? AND event_id = ? AND version = ? AND state = 'complete' AND changes() = 1" +
    ' ON CONFLICT (event_id) DO NOTHING',
  indexName: 'sqlite_autoindex_mail_events_1',
};

export const NEXT_DUE: Query = {
  sql:
    `SELECT * FROM mail_events WHERE ${DUE} AND next_attempt_at <= ?` +
    ` ORDER BY last_error_code IS '${Code.LLM_BUDGET_EXHAUSTED}', created_at DESC LIMIT 1`,
  indexName: 'mail_events_due',
  sortAllowed: true,
};

export const NEXT_WAKE: Query = {
  sql: `SELECT min(next_attempt_at) AS at FROM mail_events WHERE ${DUE}`,
  indexName: 'mail_events_due',
};

export const INTERRUPTED: Query = {
  sql: "SELECT * FROM mail_events WHERE state = 'summarizing' LIMIT 10",
  indexName: 'mail_events_due',
};

export const STUCK: Query = {
  sql:
    `SELECT event_id FROM mail_events WHERE source_id = ? AND state = '${EventState.FAILED_SUMMARY}'` +
    ` AND last_error_code IN (${sqlList([...MODEL_FAILURE_CODES].sort())}) AND ${REAL_MAIL}` +
    ' ORDER BY updated_at, created_at, event_id LIMIT ?',
  indexName: 'mail_events_by_state',
  sortAllowed: true,
};

export const OWNER_ACTION: Query = {
  sql: 'SELECT request_hash, result_ref, http_status FROM owner_actions WHERE owner = ? AND action_request_id = ?',
  indexName: 'sqlite_autoindex_owner_actions_1',
};

export const ACTION_WITH_TRANSITION: Query = {
  sql:
    'INSERT INTO owner_actions' +
    ' (owner, action_request_id, kind, event_id, request_hash, result_ref, http_status, created_at)' +
    ' SELECT ?, ?, ?, event_id, ?, event_id, 200, ? FROM mail_events' +
    ' WHERE source_id = ? AND event_id = ? AND version = ? AND changes() = 1',
  indexName: 'sqlite_autoindex_mail_events_1',
};

export const ACTION_CLAIM: Query = {
  sql: 'INSERT INTO owner_actions (owner, action_request_id, kind, request_hash, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
  indexName: 'sqlite_autoindex_owner_actions_1',
};

export const ACTION_FINISH: Query = {
  sql: 'UPDATE owner_actions SET result_ref = ?, http_status = ? WHERE owner = ? AND action_request_id = ?',
  indexName: 'sqlite_autoindex_owner_actions_1',
};

export const ACTION_RELEASE: Query = {
  sql: 'DELETE FROM owner_actions WHERE owner = ? AND action_request_id = ? AND http_status IS NULL',
  indexName: 'sqlite_autoindex_owner_actions_1',
};

export const ACTION_TAKEOVER: Query = {
  sql:
    'UPDATE owner_actions SET created_at = ?, result_ref = NULL, http_status = NULL' +
    ' WHERE owner = ? AND action_request_id = ? AND request_hash = ?' +
    ' AND (http_status IS NULL AND created_at < ? OR http_status <> 200)',
  indexName: 'sqlite_autoindex_owner_actions_1',
};
