"""newsletter/app.toml's operations are what the code runs.

app.toml names this file as its ``operations_test``, and the catalog's own
check (tools/service-catalog) reads it (docs/service-catalog.md
"Operations"). Home reaches the engine's two Notion operations through the
deployment daemon's signed ``platform.ops.v1`` method (``platform_op``); the
daemon calls the route of the same id here (its ``OPERATIONS``, which its own
test holds equal to the IDL's closed list).

Each declared operation is one of ``ops_api.OPERATIONS``, with the fact that
sets its tier: the read-back changes nothing at Notion and is T1, harmless to
repeat; the forced retry hands absent writes back to the consumer and is T2.
Neither takes a target, an until, a daily limit or callers (the daemon has
none of them), calls a model or causes a signal of its own; each declares
the Notion requests one call may make at most.
"""

import pathlib
import tomllib

import fastapi
import fastapi.routing as routing

import newsletter.notion_api as notion_api
import newsletter.notion_sync as notion_sync
import newsletter.ops_api as ops_api

MANIFEST = pathlib.Path(__file__).resolve().parents[1] / "app.toml"
APP = tomllib.loads(MANIFEST.read_text(encoding="utf-8"))
OPERATIONS = {op["id"]: op for op in APP.get("operations", [])}
# One check of the two data sources, then the batch's reads, each at most
# MAX_PAGES pages.
NOTION_REQUESTS = 2 + notion_sync.NotionSync.OPS_BATCH * notion_api.MAX_PAGES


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
    for op_id, (path, _retry_absent) in ops_api.OPERATIONS.items():
        assert routes[op_id].path == path
        assert routes[op_id].methods == {"POST"}


def test_the_read_back_is_t1_and_the_forced_retry_t2():
    for op_id, (_path, retry_absent) in ops_api.OPERATIONS.items():
        tier = ("T2", "manual") if retry_absent else ("T1", "idempotent")
        op = OPERATIONS[op_id]
        assert (op["tier"], op["undo"]) == tier, op_id
    assert not ops_api.OPERATIONS["newsletter_notion_reconcile"][1]


def test_neither_takes_a_parameter_calls_a_model_or_causes_a_signal():
    for op_id, op in OPERATIONS.items():
        for field in ("target", "until_max_hours", "per_utc_day", "via"):
            assert field not in op, (op_id, field)
        assert op.get("expected_signals", []) == [], op_id
        cost = {"source_requests": NOTION_REQUESTS, "model_microusd": 0}
        assert op["cost"] == cost, op_id
