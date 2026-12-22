"""The two operator switches: maintenance refuses writes and stops the alarm, a pause takes mail and does no work."""

import time

from tests.fakes.model_router_fake import ModelRouterFake
from tests.runtime.harness import AUTH, HOOKS_HOST, mail_event, reason, sha256_hex
from tests.runtime.ops_support import OpsStack
from tests.runtime.owner_support import assert_private, assert_status, csrf_headers, event_row, seed

# Long enough for an alarm cycle (each worked step re-arms after 1 s).
QUIET_S = 2
MIB = 1 << 20
RECONCILE = "/api/v1/mailEvents/f8c1e9a0-1a98-4fb8-8ca1-4c0a3e710001:reconcile"


def test_maintenance_refuses_mail_and_owner_writes_and_stops_the_alarm(
    maintenance_stack: OpsStack, gemini: ModelRouterFake
) -> None:
    worker = maintenance_stack
    event_id, _ = mail_event()
    seed(worker, "mail_events", [event_row(event_id, "pending", int(time.time()))])

    # Bodiless, because the Worker answers before reading (test_scenarios_limits.py).
    status = worker.headers_only_status(HOOKS_HOST, "POST", "/hooks/mail", AUTH | {"content-length": "0"})
    assert status == 503
    worker.trigger_cron()
    time.sleep(QUIET_S)

    assert worker.event(event_id)["state"] == "pending" and gemini.calls() == []
    assert worker.overview()["switches"]["maintenance_mode"] is True
    response = worker.reconcile(event_id, "dismiss")
    assert (response.status_code, reason(response)) == (503, "MAINTENANCE")


def test_maintenance_blocks_writes_after_the_csrf_check(maintenance_stack: OpsStack) -> None:
    headers = csrf_headers() | {"content-type": "application/json"}
    for path in (RECONCILE, "/api/v1/latestReports:recompute"):
        response = maintenance_stack.owner.post(path, headers=headers)
        assert response.status_code == 503, path
        assert_status(response, 503, "MAINTENANCE")
        assert response.headers["retry-after"] == "300"
        assert_private(response)

    missing_header = maintenance_stack.owner.post(
        RECONCILE,
        headers={name: value for name, value in headers.items() if name != "x-csrf-token"},
    )
    assert_status(missing_header, 403, "CSRF_FAILED")
    forged = maintenance_stack.owner.post(RECONCILE, headers=headers | {"origin": "https://evil.example"})
    assert_status(forged, 403, "CSRF_FAILED")


def test_maintenance_keeps_reads(maintenance_stack: OpsStack) -> None:
    for path in ("/api/v1/integration", "/api/v1/mailEvents", "/api/v1/serviceStatus"):
        assert maintenance_stack.owner.get(path).status_code == 200, path


def test_processing_paused_stores_mail_of_the_largest_size_but_does_no_work(
    paused_stack: OpsStack, gemini: ModelRouterFake
) -> None:
    event_id, body = mail_event(size=MIB)
    response = paused_stack.post_event(body)
    assert response.status_code == 204, response.text

    paused_stack.trigger_cron()
    time.sleep(QUIET_S)

    [row] = paused_stack.d1(
        "SELECT state, payload_hash, length(CAST(payload AS BLOB)) AS size"
        f" FROM mail_events WHERE event_id = '{event_id}'"
    )
    assert row == {"state": "pending", "payload_hash": sha256_hex(body), "size": MIB}
    assert gemini.calls() == []
    assert paused_stack.overview()["switches"]["processing_paused"] is True
