"""todofy/app.toml's ``[[operations]]`` are what the code runs (docs/service-catalog.md "Operations"): app.toml names
this file as its ``operations_test``, and the catalog's own check (tools/service-catalog) reads it.

Each ``run_op`` operation is one core/op_catalog.py's OPERATION_TABLE runs, with the same tier, undo kind, target,
until, runs per UTC day, callers and model spend cap; the Ops entrypoint's status reports the capability
``op_catalog`` that Home needs to call it; and the guard stays the ``shed`` of the guarded entry.
"""

import tomllib
from datetime import UTC, datetime
from pathlib import Path

from ziyixi_proto.ops.catalog.v1 import op_catalog_pb as pb

from todofy.core import op_catalog, ops

APP = tomllib.loads((Path(__file__).resolve().parents[2] / "app.toml").read_text(encoding="utf-8"))
OPERATIONS = APP["operations"]


def test_every_run_op_operation_is_one_the_code_runs_with_the_same_facts():
    declared = {op["id"]: op for op in OPERATIONS if op["method"] == "run_op"}
    assert set(declared) == set(op_catalog.OPERATION_TABLE)
    for op_id, facts in op_catalog.OPERATION_TABLE.items():
        op = declared[op_id]
        assert (op["tier"], op["undo"]) == (facts.tier, facts.undo), op_id
        assert (op.get("target"), op.get("until_max_hours")) == (facts.target, facts.until_max_hours), op_id
        assert op.get("per_utc_day") == facts.per_utc_day, op_id
        assert (tuple(op["via"]) if "via" in op else None) == facts.via, op_id
        # An operation that calls a model declares the cap the code enforces; none reads an outside data source.
        assert op["cost"]["model_microusd"] == facts.model_microusd, op_id
        assert op["cost"]["source_requests"] == 0, op_id
    assert "expected_signals" not in declared["retry_stuck_events"]
    # pause_processing writes only the object's own SQLite, and its hold is the signal the status reports.
    pause = declared["pause_processing"]
    assert pause["cost"] == {"source_requests": 0, "storage_requests": 0, "model_microusd": 0}
    assert pause["expected_signals"] == [
        {"source": "todofy", "code": "op_paused"},
        {"source": "todofy", "code": "due_backlog"},
        {"source": "todofy", "code": "attention"},
    ]


def test_pause_processing_takes_exactly_the_until_it_declares():
    now = 1_795_000_000_000
    bound = op_catalog.OPERATION_TABLE["pause_processing"].until_max_hours * 3_600_000

    def request(until_ms: int | None, target: str | None = None) -> pb.RunOpInput:
        moment = None if until_ms is None else datetime.fromtimestamp(until_ms / 1000, UTC)
        until = None if moment is None else moment.strftime("%Y-%m-%dT%H:%M:%SZ")
        return pb.RunOpInput(
            run_id="op-2026-11-28-3f9c1a2b", op="pause_processing", target=target, until=until, reason="r", via="agent"
        )

    refusal = op_catalog.pause_refusal
    assert refusal(request(now + bound), maintenance=False, now_ms=now) is None
    assert refusal(request(now + bound + 1000), maintenance=False, now_ms=now) == "until_too_far"
    assert refusal(request(None), maintenance=False, now_ms=now) == "invalid_argument"
    assert refusal(request(now + 1000, "x"), maintenance=False, now_ms=now) == "invalid_argument"
    assert refusal(request(now - 1000), maintenance=False, now_ms=now) is None  # an end


def test_the_status_reports_op_catalog_and_the_guard_stays_shed():
    assert "op_catalog" in ops.CAPABILITIES
    assert [op["id"] for op in OPERATIONS if op["method"] == "set_guard"] == ["shed"]
    [entry] = APP["entries"]
    assert (entry["status"]["type"], entry["status"]["guard"]) == ("ops_v1", True)
