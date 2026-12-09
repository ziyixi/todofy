"""The daily mail report's archive copy (core/notes_archive.py, runtime/notes_archive.py) on host CPython: the
document's Markdown, which reports it keeps, and the step over host D1 and the object's SQLite (host_support.py) with
a synthetic ArchiveDocument: one call per changed copy, none for an unchanged one, backoff after failures and a day
after a refusal, nothing without the binding, and TodofyCore's alarm loop taking the step only when nothing else ran.
Synthetic only.
"""

import asyncio
import json
import sys
import types
from collections.abc import Iterator
from typing import Any

import pytest

from tests.unit.host_support import D1, ObjectSql, stubbed_pyodide
from todofy.core import notes_archive as rules

NOW = 1_790_607_600  # 2026-09-28T15:00:00Z, after the 13:30 precompute
DAY = "2026-09-28"
DOC = "20260928150000-abcdefg"
SUMMARY_TEXT = "\n".join(
    [
        "Urgent",
        "一、包裹需在今天18:00前领取，否则退回。",
        "Important",
        "一、项目负责人请你审阅方案 *草稿* [v2]。",
        "Normal",
        "无。",
        "Low Priority",
        "- 商家推广 #促销 今晚结束。",
    ]
)


def summary(text: str = SUMMARY_TEXT, *, status: str = "ok", at: str = f"{DAY}T13:30:05Z") -> dict[str, Any]:
    return {
        "summary": text,
        "task_count": 12,
        "time_window_hours": 24,
        "status": status,
        "model": "synthetic-model",
        "computed_at": at,
        "window_start": "2026-09-27T13:30:00Z",
        "window_end": "2026-09-28T13:30:00Z",
    }


def recommendation(*, at: str = f"{DAY}T13:31:00Z", status: str = "ok") -> dict[str, Any]:
    tasks = [
        {"rank": 2, "title": "回复 [合成] 邮件", "reason": "对方等待\n确认。"},
        {"rank": 1, "title": "领取包裹", "reason": "今天 18:00 截止。"},
    ]
    return {
        "tasks": tasks if status == "ok" else [],
        "model": "synthetic-model",
        "task_count": 12,
        "status": status,
        "top_n": 10,
        "computed_at": at,
        "window_start": "2026-09-27T13:30:00Z",
        "window_end": "2026-09-28T13:30:00Z",
    }


def test_the_summary_keeps_its_text_and_its_categories_become_headings() -> None:
    markdown = rules.summary_markdown(SUMMARY_TEXT)
    assert markdown.split("\n\n") == [
        "## Urgent（紧急）",
        "一、包裹需在今天18:00前领取，否则退回。",
        "## Important（重要）",
        "一、项目负责人请你审阅方案 \\*草稿\\* \\[v2\\]。",
        "## Normal（一般）",
        "无。",
        "## Low Priority（低优先级）",
        "\\- 商家推广 \\#促销 今晚结束。",
    ]


def test_the_request_is_one_document_a_day_with_the_recommendation() -> None:
    value = rules.request(summary(), recommendation())
    assert value is not None
    assert value["key"] == f"daily-report:{DAY}"
    assert value["title"] == f"{DAY} 邮件日报"
    assert value["folders"] == ["2026-09"]
    parts = value["markdown"].split("\n\n")
    assert parts[0].startswith("> 窗口：2026-09-27T13:30:00Z – 2026-09-28T13:30:00Z · 邮件 12 封")
    assert parts[-3:] == [
        "## 今日推荐",
        "1\\. **领取包裹**：今天 18:00 截止。",
        "2\\. **回复 \\[合成\\] 邮件**：对方等待 确认。",
    ]
    assert value["attributes"] == {
        "kind": "daily-report",
        "day": DAY,
        "mail-count": "12",
        "model": "synthetic-model",
        "recommended": "2",
    }
    # Without a usable recommendation of the same day, the summary alone.
    for other in (None, recommendation(at="2026-09-27T13:31:00Z"), recommendation(status="model_output_invalid")):
        alone = rules.request(summary(), other)
        assert alone is not None and "今日推荐" not in alone["markdown"] and "recommended" not in alone["attributes"]


def test_only_an_ok_summary_is_kept() -> None:
    assert rules.request(None, recommendation()) is None
    assert rules.request(summary(status="empty_window"), None) is None
    assert rules.request(summary("  \n"), None) is None
    assert rules.request(summary(at="not a time"), None) is None


def test_long_text_stops_at_a_paragraph(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(rules, "MAX_MARKDOWN", 300)
    value = rules.request(summary("\n".join(f"第{n}项：合成事项。" for n in range(100))), None)
    assert value is not None and len(value["markdown"]) < 330
    assert value["markdown"].endswith("（正文过长，此处截断。）")


def test_fingerprints_retries_answers_and_refusals() -> None:
    first = rules.request(summary(), None)
    assert first is not None
    assert rules.fingerprint(first) == rules.fingerprint(json.loads(json.dumps(first)))
    # Only what the document shows counts: a recompute with the same text is the same copy.
    assert rules.fingerprint(first) == rules.fingerprint(rules.request(summary(at=f"{DAY}T14:00:00Z"), None) or {})
    assert rules.fingerprint(first) != rules.fingerprint(rules.request(summary("Urgent\n无。"), None) or {})
    assert [rules.retry_delay(n) for n in (1, 2, 3)] == [60, 120, 240]
    assert rules.retry_delay(40) == rules.RETRY_MAX_S
    assert rules.answer_valid({"document_id": DOC, "outcome": "unchanged"})
    assert not rules.answer_valid({"document_id": "x", "outcome": "created"})
    assert not rules.answer_valid({"document_id": DOC, "outcome": "deleted"})
    assert rules.refusal("Error: invalid_input") == "invalid_input"
    assert rules.refusal("Error: daily_limit") == "daily_limit"
    assert rules.refusal("Error: something else") == ""
    with pytest.raises(ValueError):
        rules.load_state({"sent": 1})


class Notes:
    """A synthetic ArchiveDocument: one document per key, unchanged for the same request, or the queued failures."""

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self.documents: dict[str, str] = {}
        self.fail: list[Exception | dict[str, Any]] = []

    async def archiveDocument(self, request: dict[str, Any]) -> dict[str, Any]:  # the binding's name
        self.calls.append(request)
        if self.fail:
            failure = self.fail.pop(0)
            if isinstance(failure, Exception):
                raise failure
            return failure
        digest = json.dumps(request, sort_keys=True)
        outcome = "unchanged" if self.documents.get(request["key"]) == digest else "created"
        self.documents[request["key"]] = digest
        return {"document_id": DOC, "outcome": outcome}


class Rig:
    def __init__(self, module: Any) -> None:
        self.module = module
        self.notes = Notes()
        self.env = types.SimpleNamespace(DB=D1(), NOTES_ARCHIVE=self.notes, REPORT_DEFAULT_TOP="10")
        self.store = ObjectSql()
        for statement in module.DO_SCHEMA:
            self.store.exec(statement)

    def report(self, kind: str, payload: dict[str, Any]) -> None:
        self.env.DB.sql(
            "INSERT INTO daily_reports (kind, top_n, day, status, payload_json, task_count, window_start, window_end,"
            " computed_at) VALUES (?, ?, ?, ?, ?, 12, 0, 0, ?) ON CONFLICT (kind, top_n, day) DO UPDATE SET"
            " status = excluded.status, payload_json = excluded.payload_json, computed_at = excluded.computed_at",
            kind,
            0 if kind == "summary" else 10,
            payload["computed_at"][:10],
            payload["status"],
            json.dumps(payload),
            NOW,
        )

    def run(self, now: int) -> Any:
        asyncio.run(self.module.run(self.env, self.store, now))
        return self.module.load(self.store)


@pytest.fixture
def rig(monkeypatch: pytest.MonkeyPatch) -> Iterator[Rig]:
    with stubbed_pyodide(monkeypatch):
        from todofy.runtime import notes_archive

        yield Rig(notes_archive)


def test_a_changed_copy_is_sent_once(rig: Rig) -> None:
    assert rig.module.due_s(rig.env, rig.store) == 0
    # No report yet: nothing to send, look again later.
    state = rig.run(NOW)
    assert rig.notes.calls == [] and state.next_at == NOW + rules.CHECK_S
    rig.report("summary", summary())
    state = rig.run(NOW)
    assert [call["key"] for call in rig.notes.calls] == [f"daily-report:{DAY}"]
    assert state.document_id == DOC and state.next_at == NOW + rules.CHECK_S and state.error == ""
    # Unchanged: no call at all.
    rig.run(NOW + rules.CHECK_S)
    assert len(rig.notes.calls) == 1
    # The recommendation arrives: the same document is sent again, with it.
    rig.report("recommendation", recommendation())
    rig.run(NOW + 2 * rules.CHECK_S)
    assert len(rig.notes.calls) == 2 and "今日推荐" in rig.notes.calls[1]["markdown"]
    # A lost state sends the current copy again; the notes application answers unchanged.
    rig.store.exec("DELETE FROM notes_archive_state")
    state = rig.run(NOW + 3 * rules.CHECK_S)
    assert len(rig.notes.calls) == 3 and state.sent == rules.fingerprint(rig.notes.calls[2])


def test_failures_back_off_and_a_refusal_waits_a_day(rig: Rig) -> None:
    rig.report("summary", summary())
    js_error = sys.modules["pyodide.ffi"].JsException
    rig.notes.fail = [js_error("Error: unavailable"), RuntimeError("boom")]
    state = rig.run(NOW)
    assert (state.attempts, state.error, state.next_at, state.sent) == (1, "unavailable", NOW + 60, "")
    state = rig.run(NOW + 60)
    assert (state.attempts, state.next_at) == (2, NOW + 60 + 120)
    rig.notes.fail = [js_error("Error: daily_limit")]
    state = rig.run(NOW + 180)
    assert (state.attempts, state.error, state.next_at) == (3, "daily_limit", NOW + 180 + 240)
    rig.notes.fail = [{"document_id": "bad", "outcome": "created"}]
    state = rig.run(NOW + 420)
    assert state.error == "invalid_answer" and state.sent == ""
    rig.notes.fail = [js_error("Error: invalid_input")]
    state = rig.run(NOW + 1000)
    assert state.error == "invalid_input" and state.next_at == NOW + 1000 + rules.REFUSED_S
    state = rig.run(NOW + 2000)
    assert state.error == "" and state.attempts == 0 and state.sent == rules.fingerprint(rig.notes.calls[-1])


def test_a_d1_failure_backs_off_without_a_call(rig: Rig) -> None:
    rig.report("summary", summary())
    rig.env.DB.failing = RuntimeError
    state = rig.run(NOW)
    assert rig.notes.calls == [] and state.error == "d1_unavailable" and state.next_at == NOW + 60


def test_nothing_without_the_binding(rig: Rig) -> None:
    del rig.env.NOTES_ARCHIVE
    rig.report("summary", summary())
    assert rig.module.due_s(rig.env, rig.store) == float("inf")
    rig.run(NOW)
    assert rig.env.DB.statements == []
    assert rig.notes.calls == []


class AlarmStorage:
    def __init__(self) -> None:
        self.alarm: int | None = None

    async def getAlarm(self) -> int | None:  # the platform's names
        return self.alarm

    async def setAlarm(self, at: int) -> None:
        self.alarm = at


def test_the_alarm_sends_the_copy_when_nothing_else_ran(monkeypatch: pytest.MonkeyPatch) -> None:
    with stubbed_pyodide(monkeypatch) as stubs:
        from todofy.runtime import backup, metrics, notes_archive, op_catalog, second_copy
        from todofy.runtime import ops as runtime_ops
        from todofy.runtime.coordinator import DO_SCHEMA, TodofyCore

        stubs["clock"]["ms"] = NOW * 1000
        rig = Rig(notes_archive)
        instance = TodofyCore.__new__(TodofyCore)
        instance.env = types.SimpleNamespace(
            DB=rig.env.DB, NOTES_ARCHIVE=rig.notes, GEMINI_DAILY_TOKEN_BUDGET="3000000", REPORT_DEFAULT_TOP="10"
        )
        instance.sql = rig.store
        instance.ctx = types.SimpleNamespace(storage=AlarmStorage())
        instance.running, instance.woken = False, False
        for statement in (
            *DO_SCHEMA,
            *backup.DO_SCHEMA,
            *metrics.DO_SCHEMA,
            *runtime_ops.DO_SCHEMA,
            *op_catalog.DO_SCHEMA,
            *second_copy.DO_SCHEMA,
        ):
            instance.sql.exec(statement)
        later = NOW + 86_400
        instance.sql.exec("UPDATE control SET next_report = ?, next_maintenance = ? WHERE id = 1", later, later)
        instance.sql.exec("UPDATE metric_flush SET next_at = ? WHERE id = 1", later)
        rig.report("summary", summary())
        asyncio.run(instance._run())
        assert [call["key"] for call in rig.notes.calls] == [f"daily-report:{DAY}"]
        # The next alarm is the copy's next look, the earliest time due.
        assert instance.ctx.storage.alarm == (NOW + rules.CHECK_S) * 1000
