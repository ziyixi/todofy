"""todofy/app.toml's ``[[operations]]`` are what the code runs (docs/service-catalog.md "Operations"): app.toml names
this file as its ``operations_test``, and the catalog's own check (tools/service-catalog) reads it.

Each ``run_op`` operation is one core/op_catalog.py's OPERATION_TABLE runs, with the same tier, undo kind, target,
until, runs per UTC day, callers and model spend cap; the Ops entrypoint's status reports the capability
``op_catalog`` that Home needs to call it; and the guard stays the ``shed`` of the guarded entry.
"""

import tomllib
from pathlib import Path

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
        # A T1 operation that calls a model declares the cap the code enforces; it reads no outside data source.
        assert op["cost"] == {"source_requests": 0, "model_microusd": facts.model_microusd}, op_id
        assert "expected_signals" not in op, op_id


def test_the_status_reports_op_catalog_and_the_guard_stays_shed():
    assert "op_catalog" in ops.CAPABILITIES
    assert [op["id"] for op in OPERATIONS if op["method"] == "set_guard"] == ["shed"]
    [entry] = APP["entries"]
    assert (entry["status"]["type"], entry["status"]["guard"]) == ("ops_v1", True)
