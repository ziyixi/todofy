"""A due mail's summary step when Model Router cannot be reached: TodofyCore on host CPython, with D1 and the object's
SQLite as host SQLite (host_support.py) and the real Router client (runtime/model.py) over a MODEL_ROUTER binding that
fails as a failed binding call or body stream reaches Python (Pyodide's JsException; in real workerd,
tests/runtime/test_clients_model.py) or as an OSError. The mail must wait for its next automatic attempt, never be
stranded mid-summary and counted as an interrupted run (three of those end it in failed_summary). Synthetic mail only.
"""

import asyncio
import json
import sys
import types
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any

import pytest

from tests import mail_contract
from tests.unit.host_support import D1, ObjectSql, stubbed_pyodide

NOW = 1_792_240_000  # 2026-10-17T12:26:40Z
DAY = 86_400
SOURCE = "mail-hero-personal"
EVENT_ID = "00000000-0000-4000-8000-000000000001"
PLAIN = json.loads(mail_contract.fixtures()["plain_text"].read_text())


class Storage:
    def __init__(self) -> None:
        self.alarm: int | None = None

    async def getAlarm(self) -> int | None:  # the platform's names
        return self.alarm

    async def setAlarm(self, at: int) -> None:
        self.alarm = at


class Router:
    """MODEL_ROUTER whose every fetch raises ``error``; it records the requests."""

    def __init__(self) -> None:
        self.error: Exception = OSError("synthetic")
        self.requests: list[Any] = []

    async def fetch(self, request: Any) -> Any:
        self.requests.append(request)
        raise self.error


@dataclass
class Host:
    core: Any
    router: Router
    clock: dict[str, int]
    js_exception: type[Exception]

    @property
    def db(self) -> D1:
        return self.core.env.DB

    def event(self) -> dict[str, Any]:
        [row] = self.db.sql("SELECT * FROM mail_events WHERE event_id = ?", EVENT_ID)
        return row

    def usage(self) -> Any:
        return self.core.sql.exec("SELECT reserved_tokens, used_tokens, calls FROM llm_usage").one()


@pytest.fixture
def host(monkeypatch: pytest.MonkeyPatch) -> Iterator[Host]:
    with stubbed_pyodide(monkeypatch) as platform:
        monkeypatch.setattr(sys.modules["workers"], "DurableObject", object, raising=False)
        js = sys.modules["js"]
        # Only what runtime/model.py's transport builds before it calls the binding.
        monkeypatch.setattr(
            js,
            "AbortController",
            types.SimpleNamespace(new=lambda: types.SimpleNamespace(signal=None, abort=lambda: None)),
            raising=False,
        )
        monkeypatch.setattr(
            js,
            "Request",
            types.SimpleNamespace(new=lambda url, options: types.SimpleNamespace(url=url, options=options)),
            raising=False,
        )
        from todofy.runtime import backup, metrics, op_catalog
        from todofy.runtime import ops as runtime_ops
        from todofy.runtime.coordinator import DO_SCHEMA, TodofyCore

        platform["clock"]["ms"] = NOW * 1000
        router = Router()
        core = TodofyCore.__new__(TodofyCore)
        core.env = types.SimpleNamespace(DB=D1(), GEMINI_DAILY_TOKEN_BUDGET="3000000", MODEL_ROUTER=router)
        core.sql = ObjectSql()
        core.ctx = types.SimpleNamespace(storage=Storage())
        core.running, core.woken = False, False
        for statement in (
            *DO_SCHEMA,
            *backup.DO_SCHEMA,
            *metrics.DO_SCHEMA,
            *runtime_ops.DO_SCHEMA,
            *op_catalog.DO_SCHEMA,
        ):
            core.sql.exec(statement)
        # Only the summary step is due: no report, retention or metrics tick in these alarms.
        core.sql.exec("UPDATE control SET next_report = ?, next_maintenance = ? WHERE id = 1", NOW + DAY, NOW + DAY)
        core.sql.exec("UPDATE metric_flush SET next_at = ? WHERE id = 1", NOW + DAY)
        payload = json.dumps(PLAIN | {"event_id": EVENT_ID}, ensure_ascii=False)
        core.env.DB.insert(
            "mail_events",
            source_id=SOURCE,
            event_id=EVENT_ID,
            payload_hash="0" * 64,
            payload=payload,
            state="pending",
            created_at=NOW - 60,
            updated_at=NOW - 60,
        )
        yield Host(core, router, platform["clock"], platform["JsException"])


@pytest.mark.parametrize("failure", ["js_exception", "os_error"])
def test_a_router_binding_that_fails_leaves_the_mail_pending_for_its_next_attempt(host: Host, failure: str):
    host.router.error = (
        host.js_exception("TypeError: Network connection lost.") if failure == "js_exception" else OSError("refused")
    )

    assert asyncio.run(host.core._step(NOW)) is True

    row = host.event()
    assert (row["state"], row["last_error_code"], row["attempt_count"], row["crashes"]) == (
        "pending",
        "summary_failed",
        1,
        0,
    )
    assert row["next_attempt_at"] == NOW + 60, "the first backoff, not at once and not given up"
    assert row["payload"] is not None, "the mail is kept for the retry"
    # The saved model and its fallback were both tried; nothing was summarized or stored.
    assert len(host.router.requests) == 2
    assert host.db.sql("SELECT count(*) AS n FROM summaries") == [{"n": 0}]
    # The reservation is settled as spent (the Router may have run the call), and none is left in flight.
    usage = host.usage()
    assert (usage.reserved_tokens, usage.calls) == (0, 1) and usage.used_tokens > 0
    assert host.core.sql.exec("SELECT count(*) AS n FROM llm_inflight").one().n == 0


def test_an_outage_across_alarms_keeps_retrying_and_is_never_counted_as_interrupted_runs(host: Host):
    host.router.error = host.js_exception("TypeError: Network connection lost.")
    for attempt in range(1, 5):
        asyncio.run(host.core._run())
        row = host.event()
        assert (row["state"], row["attempt_count"], row["crashes"], row["last_error_code"]) == (
            "pending",
            attempt,
            0,
            "summary_failed",
        ), attempt
        # Until it is due again, an alarm leaves it alone: no tight loop on a Router that is down.
        calls = len(host.router.requests)
        asyncio.run(host.core._run())
        assert (len(host.router.requests), host.event()["attempt_count"]) == (calls, attempt)
        host.clock["ms"] = row["next_attempt_at"] * 1000
    transitions = host.db.sql("SELECT to_state FROM event_transitions WHERE event_id = ? ORDER BY id", EVENT_ID)
    assert {t["to_state"] for t in transitions} == {"summarizing", "pending"}
