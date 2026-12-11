"""The daily mail report's archive copy, run by the coordinator's alarm loop (core/notes_archive.py has the rules).

TodofyCore sends the newest stored ``ok`` summary, with the same day's stored recommendation, to the notes
application's ArchiveDocument, a JavaScript entrypoint this Python Worker calls over JS RPC on its service binding
NOTES_ARCHIVE (props ``{source: todofy}``). A step reads the two newest stored reports (two D1 reads) and calls the
binding only when the copy's fingerprint changed. The state is one JSON document in the object's SQLite
(``notes_archive_state``); losing it sends the current copy again, which the notes application answers ``unchanged``.
Without the binding nothing is read or sent. Logs carry codes and counts only, never report text.
"""

import json
import re
from typing import Any

from todofy.core import notes_archive as rules
from todofy.core.sql import reports as sql
from todofy.runtime.config import report_default_top
from todofy.runtime.interop import to_js

DO_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS notes_archive_state (id INTEGER PRIMARY KEY CHECK (id = 1), doc TEXT NOT NULL)",
)
_CODE = re.compile(r"[a-z0-9_]{1,48}")


def _log(**fields: Any) -> None:
    print(json.dumps({"notes_archive": fields}))


def _binding(env: Any) -> Any | None:
    return getattr(env, "NOTES_ARCHIVE", None)


def configured(env: Any) -> bool:
    return _binding(env) is not None


def load(store: Any) -> rules.State:
    rows = store.exec("SELECT doc FROM notes_archive_state WHERE id = 1").toArray()
    if not rows:
        return rules.State()
    try:
        return rules.load_state(json.loads(rows[0].doc))
    except ValueError:
        return rules.State()


def _save(store: Any, state: rules.State) -> None:
    store.exec(
        "INSERT INTO notes_archive_state (id, doc) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET doc = excluded.doc",
        json.dumps(state.doc()),
    )


def due_s(env: Any, store: Any) -> float:
    """When the next step is due (Unix seconds); infinite without the binding, and then nothing is read."""
    if not configured(env):
        return float("inf")
    return load(store).next_at


def defer(store: Any, now: int) -> None:
    """After an unexpected failure of a step: look again in RETRY_BASE_S, so the alarm never spins on it."""
    state = load(store)
    state.next_at = now + rules.RETRY_BASE_S
    _save(store, state)


def _plain(answer: Any) -> Any:
    """A JS answer (or one the SDK converted already) as Python values."""
    return answer.to_py() if hasattr(answer, "to_py") else answer


def _message(error: Exception) -> str:
    message = getattr(error, "message", None)
    return message if isinstance(message, str) else str(error)


async def _payload(env: Any, kind: str, top_n: int) -> Any:
    row = await env.DB.prepare(sql.LATEST_REPORT.sql).bind(kind, top_n).first()
    return None if row is None else json.loads(row.payload_json)


def _failed(store: Any, state: rules.State, now: int, code: str, delay: int) -> None:
    state.attempts += 1
    state.error = code if _CODE.fullmatch(code) else "unavailable"
    state.next_at = now + delay
    _save(store, state)
    _log(outcome="failed", error=state.error, attempts=state.attempts)


async def run(env: Any, store: Any, now: int) -> None:
    """One step: send the day's copy when it changed; every outcome sets the next time, so a failure never spins."""
    binding = _binding(env)
    if binding is None:
        return
    state = load(store)
    try:
        summary = await _payload(env, "summary", 0)
        recommendation = await _payload(env, "recommendation", report_default_top(env))
    except Exception:  # noqa: BLE001  # any read failure is retried later
        _failed(store, state, now, "d1_unavailable", rules.retry_delay(state.attempts + 1))
        return
    value = rules.request(summary, recommendation)
    if value is None or rules.fingerprint(value) == state.sent:
        state.next_at = now + rules.CHECK_S
        _save(store, state)
        return
    try:
        answer = _plain(await binding.archiveDocument(to_js(value)))
    except Exception as exc:  # noqa: BLE001  # the refusal code is read from any error
        code = rules.refusal(_message(exc))
        if code == "invalid_input":
            # The same request fails the same way: look again after a day (a new report may fix it).
            _failed(store, state, now, code, rules.REFUSED_S)
        else:
            _failed(store, state, now, code or "unavailable", rules.retry_delay(state.attempts + 1))
        return
    if not rules.answer_valid(answer):
        _failed(store, state, now, "invalid_answer", rules.retry_delay(state.attempts + 1))
        return
    _save(
        store,
        rules.State(
            sent=rules.fingerprint(value),
            document_id=answer["document_id"],
            next_at=now + rules.CHECK_S,
        ),
    )
    _log(outcome=answer["outcome"])
