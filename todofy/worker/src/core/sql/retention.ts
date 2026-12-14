/** Daily cleanup (runtime/retention.ts): each statement deletes or dismisses one bounded batch. */
import type { Query } from './index.ts';
import { NATIVE_PENDING, noAction } from './mailbox.ts';

export const EXPIRE_REPORTS: Query = {
  sql: 'DELETE FROM daily_reports WHERE rowid IN (SELECT rowid FROM daily_reports WHERE day < ? LIMIT ?)',
  indexName: 'daily_reports_day',
};

export const EXPIRE_OWNER_ACTIONS: Query = {
  sql: 'DELETE FROM owner_actions WHERE rowid IN (SELECT rowid FROM owner_actions WHERE created_at < ? LIMIT ?)',
  indexName: 'owner_actions_created',
};

export const EXPIRE_AUTH_FAILURES: Query = {
  sql: 'DELETE FROM auth_failures WHERE rowid IN (SELECT rowid FROM auth_failures WHERE hour < ? LIMIT ?)',
  indexName: 'sqlite_autoindex_auth_failures_1',
};

export const EXPIRE_LEGACY_TEXT: Query = {
  sql:
    'DELETE FROM legacy_mail_text WHERE rowid IN (SELECT rowid FROM legacy_mail_text' +
    ' WHERE expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at LIMIT ?)',
  indexName: 'legacy_mail_text_expires',
};

export const EXPIRE_LEGACY_TEXT_OLD: Query = {
  sql:
    'DELETE FROM legacy_mail_text WHERE rowid IN' +
    ' (SELECT rowid FROM legacy_mail_text WHERE created_at < ? ORDER BY created_at LIMIT ?)',
  indexName: 'legacy_mail_text_created',
};

export const AUTO_DISMISS: Query = {
  sql:
    'UPDATE summaries SET triaged_at=? WHERE rowid IN (SELECT rowid FROM summaries INDEXED BY summaries_pending' +
    ` WHERE ${NATIVE_PENDING} AND created_at < ? AND ${noAction('brief', 'summary')} LIMIT ?)`,
  indexName: 'summaries_pending',
};
