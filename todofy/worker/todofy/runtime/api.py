"""The ledger's readers behind the owner API, inside the coordinator.

The readers (``overview_data``, ``event_page``, ``event_summary``, ``legacy_text_data``, ``setup``) build the
dicts that ``runtime/owner_ui.py`` maps to todofy.ui.v1's messages (proto/todofy/ui/v1, the owner API since
2026-10-02). Everything runs in the Durable Object (30 s of CPU), the single writer of the ledger.
"""

from collections.abc import Mapping
from datetime import UTC, datetime
from typing import Any

from todofy.core.backoff import DAY
from todofy.core.render import rfc3339
from todofy.core.sql import ACTIVE_STATES, views
from todofy.core.vocab import (
    ALWAYS_ATTENTION_STATES,
    ATTENTION_AGE_SECONDS,
    TERMINAL_STATES,
    EventState,
)
from todofy.runtime import backup
from todofy.runtime.config import flag, source_id, var
from todofy.runtime.interop import now_ms

# Beyond any timestamp or version, yet still passed to D1 as a JS Number (larger
# ints become BigInt, which D1 rejects).
MAX_INTEGER = 2**52
NEWEST_FIRST_START = (MAX_INTEGER, "")
OLDEST_FIRST_START = (-1, "")


def timestamp(seconds: int) -> str:
    return rfc3339(datetime.fromtimestamp(seconds, UTC))


def event_summary(row: Mapping[str, Any], now: int) -> dict[str, Any]:
    """One mail_events row (views.EVENT_SUMMARY columns or more) as an OpenAPI EventSummary."""
    state = row["state"]
    # A pending row is summarised at next_attempt_at (0: since it arrived; sql.DUE).
    next_attempt = timestamp(max(row["next_attempt_at"], row["created_at"])) if state == EventState.PENDING else None
    return {
        "event_id": row["event_id"],
        "state": state,
        "error_code": row["last_error_code"] or None,
        "attempt_count": row["attempt_count"],
        "task_id": row["task_id"] or None,
        "received_at": timestamp(row["created_at"]),
        "updated_at": timestamp(row["updated_at"]),
        "next_attempt_at": next_attempt,
        "attention": state in ALWAYS_ATTENTION_STATES
        or (state not in TERMINAL_STATES and row["created_at"] <= now - ATTENTION_AGE_SECONDS),
        "imported": bool(row["imported"]),
    }


async def overview_data(env: Any, coordinator: Any) -> dict[str, Any]:
    """The OpenAPI Overview as a dict (todofy.ui.v1 GetServiceStatus reads it too)."""
    now = now_ms() // 1000
    db, source = env.DB, source_id(env)
    counts, attention, received, due = await db.batch(
        [
            db.prepare(views.ACTIVE_COUNTS.sql).bind(source),
            db.prepare(views.ATTENTION_COUNT.sql).bind(source, now - ATTENTION_AGE_SECONDS),
            db.prepare(views.RECEIVED_SINCE.sql).bind(source, now - DAY),
            db.prepare(views.OLDEST_DUE.sql).bind(now),
        ]
    )
    # next_alarm_at and the Gemini budget live in the coordinator's storage, in API shape.
    budgets = await coordinator.budgets()
    per_state = {row["state"]: row["n"] for row in counts.results}
    oldest_due = due.results[0]["at"]
    return {
        "build": var(env, "BUILD_SHA", "unknown"),
        "now": timestamp(now),
        # The retired switches answer false and no reminder is listed: Home sends the daily reminder.
        "flags": {
            "maintenance_mode": flag(env, "MAINTENANCE_MODE"),
            # The switch or Home's timed pause_processing, the stricter.
            "processing_paused": flag(env, "PROCESSING_PAUSED") or coordinator.op_paused(),
            "force_pause_todoist": False,
            "reminder_enabled": False,
        },
        "counts": {state: per_state.get(state, 0) for state in ACTIVE_STATES},
        "attention_count": attention.results[0]["n"],
        "received_24h": received.results[0]["n"],
        "latest_reminder": None,
        "next_alarm_at": budgets["next_alarm_at"],
        "oldest_due_at": None if oldest_due is None else timestamp(oldest_due),
        "gemini": budgets["gemini"],
        "backup": backup.overview(env, coordinator.sql, now),
    }


async def event_page(
    env: Any, *, attention: bool, state: str | None, after: tuple[int, str] | None, limit: int
) -> tuple[list[dict[str, Any]], tuple[int, str] | None]:
    """One page of EventSummary dicts and the (created_at, event_id) the next page starts after, or None.

    ``attention``: the attention list, oldest first (``state`` must be None); otherwise the events in
    ``state`` (every state when None), newest first. ``after`` is the previous page's last row.
    """
    now = now_ms() // 1000
    db, source = env.DB, source_id(env)
    if attention:
        created_at, event_id = after or OLDEST_FIRST_START
        statement = db.prepare(views.ATTENTION_PAGE.sql).bind(
            source, now - ATTENTION_AGE_SECONDS, created_at, event_id, limit + 1
        )
    else:
        created_at, event_id = after or NEWEST_FIRST_START
        if state is None:
            statement = db.prepare(views.RECENT_PAGE.sql).bind(source, created_at, event_id, limit + 1)
        else:
            statement = db.prepare(views.RECENT_PAGE_BY_STATE.sql).bind(source, state, created_at, event_id, limit + 1)
    rows = (await statement.all()).results
    following = None
    if len(rows) > limit:
        last = rows[limit - 1]
        following = (int(last["created_at"]), str(last["event_id"]))
    return [event_summary(row, now) for row in rows[:limit]], following


async def legacy_text_data(env: Any, key: str) -> dict[str, Any] | None:
    """The OpenAPI LegacyText of ``key``, or None when there is none or it expired."""
    row = await env.DB.prepare(views.LEGACY_TEXT.sql).bind(key).first()
    expires_at = None if row is None else row["expires_at"]
    if row is None or (expires_at is not None and expires_at <= now_ms() // 1000):
        return None
    return {
        "event_id": row["event_id"],
        "created_at": timestamp(row["created_at"]),
        "expires_at": None if expires_at is None else timestamp(expires_at),
        "text": row["text"],
    }


def setup(env: Any) -> dict[str, Any]:
    """The core's facts for the setup page (the gateway adds its own): whether each secret is set, never its value."""
    return {
        "mail_source_id": source_id(env),
        "configured": {"model_router": getattr(env, "MODEL_ROUTER", None) is not None},
    }
