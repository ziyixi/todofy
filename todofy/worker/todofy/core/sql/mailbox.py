"""D1 statements of the Mail entry (runtime/mail.py; proto/todofy/mail/v1/mail_service.proto).

Pending mail is a summaries row still awaiting a decision, indexed by created_at and event_id. Its task link is set
once Tasks converted it (or before the native cutover, by the task an older release created). List pages return only
the brief and its 600-character fallback; the full text is read for one chosen mail.
"""

from ..mailbox import BRIEF_SOURCE_CHARS, NO_ACTION, NO_ACTION_ENDS, NO_ACTION_TRAILING
from . import Query

NATIVE_PENDING = "imported = 0 AND triaged_at IS NULL"


def _any(terms: list[str]) -> str:
    """The terms ORed as a balanced tree: D1 refuses an expression tree deeper than 100, and a flat chain of OR is
    one level per term."""
    if len(terms) == 1:
        return terms[0]
    half = len(terms) // 2
    return f"({_any(terms[:half])} OR {_any(terms[half:])})"


def no_action(brief: str, summary: str) -> str:
    """core/mailbox.needs_action's negation over a stored brief and summary: the brief ends with a NO_ACTION phrase
    once the trailing marks are trimmed, or the summary does, or it holds one followed by a NO_ACTION_ENDS mark. GLOB,
    not LIKE, so that the match is case-sensitive like Python's; no phrase holds a GLOB wildcard, the marks sit in one
    bracket set (a newline as char(10)), each pattern stays within D1's 50 bytes, and SQLite's rtrim, like
    str.rstrip, trims characters, not bytes."""
    ends = NO_ACTION_ENDS.replace("\n", "")
    terms = []
    for column, anywhere in ((brief, False), (summary, True)):
        text = f"coalesce({column},'')"
        trimmed = f"rtrim({text},'{NO_ACTION_TRAILING}')"
        terms += [f"{trimmed} GLOB '*{phrase}'" for phrase in NO_ACTION]
        if anywhere:
            terms += [f"{text} GLOB '*{phrase}[{ends}' || char(10) || ']*'" for phrase in NO_ACTION]
    return _any(terms)


# What a MailItem is made of; the received time is the event's, else the summary's (an imported row has no event).
_ITEM = (
    "s.event_id,s.created_at,s.subject,s.task_id,s.triaged_at,s.imported,s.brief,"
    f" substr(s.summary,1,{BRIEF_SOURCE_CHARS}) AS head,s.summary<>'' AS has_summary,"
    " coalesce(e.created_at,s.created_at) AS received_at,"
    f" NOT {no_action('s.brief', 's.summary')} AS needs_action"
)

NATIVE_ITEMS = Query(
    f"SELECT {_ITEM}"
    " FROM summaries s LEFT JOIN mail_events e ON e.source_id=? AND e.event_id=s.event_id"
    f" WHERE s.{NATIVE_PENDING} AND (s.created_at,s.event_id)<(?,?)"
    " ORDER BY s.created_at DESC,s.event_id DESC LIMIT ?",
    "summaries_pending",
)
# The same page, of the pending mail that needs action only (ListMailItems' needs_action_only).
NATIVE_ITEMS_NEEDING_ACTION = Query(
    f"SELECT {_ITEM}"
    " FROM summaries s LEFT JOIN mail_events e ON e.source_id=? AND e.event_id=s.event_id"
    f" WHERE s.{NATIVE_PENDING} AND (s.created_at,s.event_id)<(?,?) AND NOT {no_action('s.brief', 's.summary')}"
    " ORDER BY s.created_at DESC,s.event_id DESC LIMIT ?",
    "summaries_pending",
)
# One mail by its ID, pending or not, with its full summary.
ITEM = Query(
    f"SELECT {_ITEM},s.summary FROM summaries s LEFT JOIN mail_events e ON e.source_id=? AND e.event_id=s.event_id"
    " WHERE s.event_id=?",
    "sqlite_autoindex_summaries_1",
)
NATIVE_COUNT = Query(
    f"SELECT count(*) AS n FROM summaries INDEXED BY summaries_pending WHERE {NATIVE_PENDING}",
    "summaries_pending",
)
# Of the pending mail, how much needs action.
NEEDS_ACTION_COUNT = Query(
    f"SELECT count(*) AS n FROM summaries INDEXED BY summaries_pending"
    f" WHERE {NATIVE_PENDING} AND NOT {no_action('brief', 'summary')}",
    "summaries_pending",
)
# Pending mail that arrived in a window (bind its start and end): the morning brief's carryover pool without its cap.
PENDING_BETWEEN = Query(
    f"SELECT count(*) AS n FROM summaries INDEXED BY summaries_pending"
    f" WHERE created_at > ? AND created_at <= ? AND {NATIVE_PENDING}",
    "summaries_pending",
)
# Compare-and-set on the pending mail as it was read: bind the task, the time, the event and the task link read with
# its etag (the only part of the etag that can change while the mail is pending). summaries.category_id stays as the
# old Plan left it; the mail category a conversion takes is Tasks' alone.
MARK_CONVERTED = Query(
    f"UPDATE summaries SET task_id=?,triaged_at=? WHERE event_id=? AND task_id=? AND {NATIVE_PENDING}",
    "sqlite_autoindex_summaries_1",
)
# Dismisses pending mail without a task: bind the time, then the IDs as a JSON array. The summary and the ledger stay.
# PENDING_EVENTS, read just before it in the same batch, names the mail it dismisses.
PENDING_EVENTS = Query(
    f"SELECT event_id FROM summaries WHERE event_id IN (SELECT value FROM json_each(?)) AND {NATIVE_PENDING}",
    "sqlite_autoindex_summaries_1",
)
DISMISS = Query(
    f"UPDATE summaries SET triaged_at=? WHERE event_id IN (SELECT value FROM json_each(?)) AND {NATIVE_PENDING}",
    "sqlite_autoindex_summaries_1",
)
FORGET_EVENTS = Query(
    f"DELETE FROM summaries WHERE event_id IN (SELECT value FROM json_each(?)) AND {NATIVE_PENDING}",
    "sqlite_autoindex_summaries_1",
)
EXISTING_EVENTS = Query(
    "SELECT event_id FROM summaries WHERE event_id IN (SELECT value FROM json_each(?))",
    "sqlite_autoindex_summaries_1",
)

# event_transitions is never cleaned. Its primary-key cursor advances across every transition, including ones that
# have no native pending summary. LIMIT is applied before joining, so filtering cannot turn one poll into a scan.
READY_HEAD = Query("SELECT coalesce(max(id),0) AS id FROM event_transitions", "rowid")
READY_PAGE = Query(
    "WITH scanned AS MATERIALIZED ("
    " SELECT id,event_id,to_state FROM event_transitions WHERE id > ? ORDER BY id LIMIT 50"
    ") SELECT t.id,s.event_id,s.created_at FROM scanned t"
    " LEFT JOIN summaries s ON s.event_id=t.event_id AND t.to_state='complete'"
    f" AND s.{NATIVE_PENDING} ORDER BY t.id",
    "sqlite_autoindex_summaries_1",
    sort_allowed=True,
)
