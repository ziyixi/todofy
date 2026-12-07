"""Daily cleanup (runtime/retention.py): each statement deletes or dismisses one bounded batch.

Bind the cutoff, then the batch size (AUTO_DISMISS first binds the time). The
inner select walks the named index; the outer statement then hits each row by
rowid. ``mail_events`` is never cleaned: it is the webhook dedupe ledger; nor is
``summaries``, Mail's content, which only the owner deletes. Retention only
dismisses the pending mail whose brief needs no action, and keeps its summary.
"""

from . import Query
from .mailbox import NATIVE_PENDING, no_action

EXPIRE_REPORTS = Query(
    "DELETE FROM daily_reports WHERE rowid IN (SELECT rowid FROM daily_reports WHERE day < ? LIMIT ?)",
    "daily_reports_day",
)
EXPIRE_OWNER_ACTIONS = Query(
    "DELETE FROM owner_actions WHERE rowid IN (SELECT rowid FROM owner_actions WHERE created_at < ? LIMIT ?)",
    "owner_actions_created",
)
EXPIRE_AUTH_FAILURES = Query(
    "DELETE FROM auth_failures WHERE rowid IN (SELECT rowid FROM auth_failures WHERE hour < ? LIMIT ?)",
    "sqlite_autoindex_auth_failures_1",
)
# The cutoff is "now": expires_at is the moment the text may go.
EXPIRE_LEGACY_TEXT = Query(
    "DELETE FROM legacy_mail_text WHERE rowid IN (SELECT rowid FROM legacy_mail_text"
    " WHERE expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at LIMIT ?)",
    "legacy_mail_text_expires",
)
# LEGACY_TEXT_RETENTION_DAYS > 0: the cutoff is now minus that many days.
EXPIRE_LEGACY_TEXT_OLD = Query(
    "DELETE FROM legacy_mail_text WHERE rowid IN"
    " (SELECT rowid FROM legacy_mail_text WHERE created_at < ? ORDER BY created_at LIMIT ?)",
    "legacy_mail_text_created",
)
# Pending mail whose stored brief needs no action (core/mailbox.needs_action), summarised before the cutoff, leaves
# the inbox as if the owner had dismissed it. Bind the time, the cutoff, then the batch size.
AUTO_DISMISS = Query(
    "UPDATE summaries SET triaged_at=? WHERE rowid IN (SELECT rowid FROM summaries INDEXED BY summaries_pending"
    f" WHERE {NATIVE_PENDING} AND created_at < ? AND {no_action('brief')} LIMIT ?)",
    "summaries_pending",
)
