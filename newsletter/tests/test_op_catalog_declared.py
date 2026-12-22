"""newsletter/app.toml's operations are what the code runs.

app.toml names this file as its ``operations_test``, and the catalog's own
check (tools/service-catalog) reads it (docs/service-catalog.md
"Operations"). Home reaches the engine's two operations through the
deployment daemon's signed ``platform.ops.v1`` method (``platform_op``); the
daemon calls the route of the same id here (its ``OPERATIONS``, which its own
test holds equal to the IDL's closed list).

Both settled uncertain writes to Notion, which Newsletter stopped writing to on
2026-12-09, and now only answer ``notion_disabled``: neither asks a source,
calls a model or causes a signal. Their tiers stay as the owner approved them.
"""

import pathlib
import tomllib

import fastapi
import fastapi.routing as routing

import newsletter.ops_api as ops_api

MANIFEST = pathlib.Path(__file__).resolve().parents[1] / "app.toml"
APP = tomllib.loads(MANIFEST.read_text(encoding="utf-8"))
OPERATIONS = {op["id"]: op for op in APP.get("operations", [])}


def test_every_operation_is_a_route_of_the_engine_that_the_daemon_calls():
    assert set(OPERATIONS) == set(ops_api.OPERATIONS)
    assert {op["method"] for op in OPERATIONS.values()} == {"platform_op"}
    app = fastapi.FastAPI()
    ops_api.register(app, "synthetic-operations-token-0123456789")
    routes = {
        route.name: route
        for route in app.routes
        if isinstance(route, routing.APIRoute)
    }
    for op_id, path in ops_api.OPERATIONS.items():
        assert routes[op_id].path == path
        assert routes[op_id].methods == {"POST"}


def test_the_read_back_is_t1_and_the_forced_retry_t2():
    assert {
        op_id: (op["tier"], op["undo"]) for op_id, op in OPERATIONS.items()
    } == {
        "newsletter_notion_reconcile": ("T1", "idempotent"),
        "newsletter_notion_retry": ("T2", "manual"),
    }


def test_neither_takes_a_parameter_calls_a_model_or_causes_a_signal():
    for op_id, op in OPERATIONS.items():
        for field in ("target", "until_max_hours", "per_utc_day", "via"):
            assert field not in op, (op_id, field)
        assert op.get("expected_signals", []) == [], op_id
        cost = {"source_requests": 0, "model_microusd": 0}
        assert op["cost"] == cost, op_id
