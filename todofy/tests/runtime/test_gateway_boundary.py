"""The boundary between the gateway ("todofy") and todofy-core (docs/gateway-contract.md §2–§4).

The object has no HTTP routes: the gateway calls its RPC methods, and every answer is a
plain result the gateway turns into the response. A client's own x-todofy-* headers do nothing.
Hashed assets may be cached, the SPA fallback never.
"""

import json
import re
import uuid
from typing import Any

import httpx
from ziyixi_proto.todofy.ui.v1 import todofy_ui_service_pb as pb
from ziyixi_proto.wire_json import from_wire

from tests.core_constants import MESSAGES, ApiError
from tests.fakes.model_router_fake import ModelRouterFake
from tests.fakes.server import Reply
from tests.runtime.harness import AUTH, OWNER, ROOT, Worker, error_code, mail_event, reason
from tests.runtime.ops_support import OpsStack
from tests.runtime.owner_support import PRIVATE_HEADERS, assert_private, assert_status

REQUEST_ID = re.compile(r"[0-9a-f]{16}")
CLIENT_REQUEST_ID = "0123456789abcdef"
INTRUDER = "intruder@example.org"
IMMUTABLE = "private, max-age=31536000, immutable"


def _envelope_id(response: httpx.Response) -> str:
    request_id = response.json()["error"]["request_id"]
    assert REQUEST_ID.fullmatch(request_id), request_id
    return request_id


def _rpc(stack: OpsStack, method: str, *args: Any, body: bytes | None = None) -> Any:
    params = {"args": json.dumps(args)} | ({} if body is None else {"body": "1"})
    response = stack.hooks.post(f"/rpc/{method}", params=params, content=body)
    assert response.status_code == 200, response.text
    return response.json()


def _error(status: int, code: ApiError) -> dict[str, Any]:
    return {"status": status, "body": None, "error": {"code": code, "message": MESSAGES[code]}, "retry_after": None}


def test_the_object_has_no_http_routes(stack: OpsStack) -> None:
    # Even a request carrying the former internal marker is refused; the gateway uses RPC only.
    event_id, body = mail_event()
    headers = {
        "x-todofy-internal": "1",
        "x-todofy-owner": OWNER,
        "x-todofy-request-id": CLIENT_REQUEST_ID,
        "content-type": "application/json",
        "idempotency-key": event_id,
    }
    for method, path, content in (
        ("POST", "/ingest", body),
        ("POST", "/newsletter/auth-failure", None),
        ("GET", "/api/v1/serviceStatus", None),
    ):
        response = stack.hooks.request(method, f"/fetch{path}", headers=headers, content=content)
        assert (response.status_code, error_code(response)) == (404, "not_found"), path
        assert response.headers.get("retry-after") is None
        assert _envelope_id(response) != CLIENT_REQUEST_ID
    assert stack.d1("SELECT count(*) AS n FROM mail_events") == [{"n": 0}]
    assert stack.d1("SELECT count(*) AS n FROM auth_failures") == [{"n": 0}]


def test_rpc_answers_plain_results(stack: OpsStack) -> None:
    event_id, body = mail_event()
    no_content = {"status": 204, "body": None, "error": None, "retry_after": None}
    assert _rpc(stack, "ingest", event_id, body=body) == no_content
    assert stack.d1(f"SELECT count(*) AS n FROM mail_events WHERE event_id = '{event_id}'")[0]["n"] == 1
    assert _rpc(stack, "ingest", str(uuid.uuid4()), body=body) == _error(400, ApiError.INVALID_PAYLOAD)
    assert _rpc(stack, "newsletter_auth_failure") == _error(401, ApiError.UNAUTHORIZED)
    assert _rpc(stack, "newsletter", "weekly", "") == _error(404, ApiError.NOT_FOUND)
    setup = _rpc(stack, "setup")
    assert set(setup) == {"mail_source_id", "configured"}
    assert set(setup["configured"]) == {"model_router"}

    # todofy.ui.v1: the response message as wire JSON text, and the next page's cursor.
    page = _rpc(stack, "owner_ui", OWNER, "ListMailEvents", '{"page_size":1}', None)
    assert set(page) == {"ok", "next_cursor"}
    listed = from_wire(pb.ListMailEventsResponse, json.loads(page["ok"]), strict=True).message
    assert [event.name for event in listed.mail_events] == [f"mailEvents/{event_id}"]


def test_owner_ui_needs_a_usable_owner_and_reads_every_request_strictly(stack: OpsStack) -> None:
    for owner in ("", "owner.example.com", "a@" + "x" * 253):
        result = _rpc(stack, "owner_ui", owner, "GetServiceStatus", '{"name":"serviceStatus"}', None)
        assert result == {"error": "UNAUTHORIZED", "detail": None, "retry_after": None}, owner
    for method, request_json in (
        ("ListMailEvents", '{"limit":1}'),
        ("ListMailEvents", "not json"),
        ("ReconcileMailEvent", '{"name":"mailEvents/x"}'),
        ("GetServiceStatus", '{"name":"overview"}'),
    ):
        result = _rpc(stack, "owner_ui", OWNER, method, request_json, None)
        assert result == {"error": "BAD_REQUEST", "detail": None, "retry_after": None}, request_json
    unknown = _rpc(stack, "owner_ui", OWNER, "GetIntegration", '{"name":"integration"}', None)
    assert unknown["error"] == "NOT_FOUND"  # the gateway's own rpc


def test_client_internal_headers_never_reach_the_object(worker: Worker) -> None:
    forged = {"x-todofy-request-id": CLIENT_REQUEST_ID, "x-todofy-owner": INTRUDER, "x-todofy-internal": "0"}

    # Owner host: the answer carries the gateway's request ID, not the client's.
    missing = worker.owner.get(f"/api/v1/mailEvents/{uuid.uuid4()}", headers=forged)
    assert (missing.status_code, reason(missing)) == (404, "NOT_FOUND")
    [info] = [d for d in missing.json()["error"]["details"] if d["@type"].endswith("google.rpc.RequestInfo")]
    assert REQUEST_ID.fullmatch(info["request_id"]) and info["request_id"] != CLIENT_REQUEST_ID

    # The owner the object records is the one from Access, whatever the client claims.
    request_id = str(uuid.uuid4())
    body = {"kind": "summary", "request_id": request_id}
    recomputed = worker.post_owner("/api/v1/latestReports:recompute", body, headers=forged)
    assert recomputed.status_code == 200, recomputed.text
    rows = worker.d1(f"SELECT owner FROM owner_actions WHERE action_request_id = '{request_id}'")
    assert rows == [{"owner": OWNER}]

    # Hooks host: a forged marker of "0" does not stop the gateway's own request.
    event_id, event = mail_event()
    assert worker.post_event(event, headers=forged).status_code == 204
    assert worker.event(event_id) is not None
    rejected = worker.post_event(b'{"type":"mail.received.v1"}', event_id=event_id, headers=forged)
    assert (rejected.status_code, error_code(rejected)) == (400, "invalid_payload")
    assert _envelope_id(rejected) != CLIENT_REQUEST_ID


def test_hashed_assets_are_cached_but_the_spa_fallback_is_not(worker: Worker) -> None:
    asset = next(path for path in sorted((ROOT / "uiassets" / "dist" / "assets").iterdir()) if path.is_file())
    served = worker.owner.get(f"/assets/{asset.name}")
    assert served.status_code == 200
    assert served.content == asset.read_bytes()
    assert not served.headers["content-type"].startswith("text/html")
    assert served.headers["cache-control"] == IMMUTABLE
    for name, value in PRIVATE_HEADERS.items():
        assert name == "cache-control" or served.headers[name] == value, name
    assert "frame-ancestors 'none'" in served.headers["content-security-policy"]

    # A missing hashed file gets the SPA's index.html (200): it must not be cached as that file.
    navigate = {"accept": "text/html", "sec-fetch-mode": "navigate"}
    script = {"accept": "*/*", "sec-fetch-dest": "script"}
    missing = f"/assets/missing-{uuid.uuid4().hex[:8]}.js"
    for path, headers in ((missing, script), (missing, navigate), ("/", navigate), ("/attention", navigate)):
        fallback = worker.owner.get(path, headers=headers)
        assert fallback.status_code == 200, path
        assert fallback.headers["content-type"].startswith("text/html"), path
        assert_private(fallback)

    # Assets exist only on the owner host.
    assert worker.hooks.get(f"/assets/{asset.name}").status_code == 404


def test_the_mail_entry_has_no_public_route(worker: Worker) -> None:
    """Tasks and the Personal MCP reach MailService only through a binding of the Mail entrypoint."""
    for path in ("/api/mail/v1/mailItems", "/api/mail/v1/mailInbox", "/api/plus/v1/mailItems"):
        assert worker.hooks.get(path).status_code == 404, path
        owner = worker.owner.get(path)
        assert (owner.status_code, reason(owner)) == (404, "NOT_FOUND"), path


def test_each_host_serves_only_its_own_routes(worker: Worker) -> None:
    health = worker.hooks.get("/health")
    body = health.json()
    # The newsletter's startup preflight checks service and status (Go-era shape).
    expected = {"build": "test", "service": "todofy", "status": "healthy"}
    assert (health.status_code, {key: body[key] for key in expected}) == (200, expected)
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", body["timestamp"])
    with worker.client("other.example") as other:
        for path in ("/health", "/", "/api/v1/serviceStatus"):
            assert other.get(path).status_code == 404
    assert worker.hooks.get("/api/v1/serviceStatus").status_code == 404
    # Static assets answer on the public host; the webhook and health handlers never see the request.
    assert worker.owner.post("/hooks/mail", headers=AUTH).status_code == 405
    assert worker.owner.get("/health").headers["content-type"].startswith("text/html")
    assert worker.owner.get("/api/summary").status_code == 404


def test_owner_api_errors_are_google_rpc_status(worker: Worker, gemini: ModelRouterFake) -> None:
    error = assert_status(worker.owner.get("/api/v1/nope"), 404, "NOT_FOUND")
    [request] = [detail for detail in error["details"] if detail["@type"].endswith("google.rpc.RequestInfo")]
    assert REQUEST_ID.fullmatch(request["request_id"])
    wrong_method = worker.owner.request("DELETE", "/api/v1/serviceStatus", headers=worker.csrf_headers())
    assert_status(wrong_method, 405, "METHOD_NOT_ALLOWED")
    assert wrong_method.headers["allow"] == "GET, HEAD, OPTIONS"
    denied = Reply(403, {"error": {"code": 403, "status": "PERMISSION_DENIED", "message": "Synthetic"}})
    gemini.queue("GET", "/api/model/v1/models", denied)
    not_configured = worker.owner.get("/api/v1/modelSettings")
    assert_status(not_configured, 503, "NOT_CONFIGURED")
    assert_private(not_configured)
    assert len(gemini.received("GET", "/api/model/v1/models")) == 1 and gemini.calls() == []
