"""The owner surface after real traffic: imported legacy rows, reads the IDL accepts."""

import time
import uuid

from ziyixi_proto.todofy.ui.v1 import mail_event_pb, reports_pb, status_pb
from ziyixi_proto.todofy.ui.v1 import todofy_ui_service_pb as pb

from tests.core_constants import LEGACY_EVENT_CODES
from tests.runtime.harness import OWNER, Worker, mail_event
from tests.runtime.owner_support import assert_message


def test_older_rows_keep_their_retired_error_codes(worker: Worker) -> None:
    """Rows the Go service, or the releases that still wrote tasks, left with a code nothing writes any more."""
    old = int(time.time()) - 40 * 86400
    ids = {code: str(uuid.uuid4()) for code in LEGACY_EVENT_CODES}
    rows = ", ".join(
        f"('mail-hero-personal', '{event_id}', '{'0' * 64}', NULL, 'ignored', '{code}', 1, {old}, {old})"
        for code, event_id in ids.items()
    )
    worker.d1(
        "INSERT INTO mail_events (source_id, event_id, payload_hash, payload, state, last_error_code, imported,"
        f" created_at, updated_at) VALUES {rows}"
    )

    for code, event_id in ids.items():
        event = assert_message(worker.owner.get(f"/api/v1/mailEvents/{event_id}"), mail_event_pb.MailEvent)
        assert (event["error_code"], event["imported"], "allowed_actions" in event) == (code, True, False), code


def test_every_read_matches_the_idl_after_traffic(worker: Worker) -> None:
    event_id, body = mail_event()
    assert worker.post_event(body).status_code == 204
    worker.wait_event(event_id, {"complete"})

    status = assert_message(worker.owner.get("/api/v1/serviceStatus"), status_pb.ServiceStatus)
    assert status["received_last_day_count"] >= 1 and status["build"] == "test"
    recent = assert_message(worker.owner.get("/api/v1/mailEvents", params={"page_size": 1}), pb.ListMailEventsResponse)
    assert recent["mail_events"][0]["name"] == f"mailEvents/{event_id}"
    assert_message(
        worker.owner.get("/api/v1/mailEvents", params={"filter": "attention = true"}), pb.ListMailEventsResponse
    )
    integration = assert_message(worker.owner.get("/api/v1/integration"), status_pb.Integration)
    # The pipeline files mail in Tasks' Inbox: no default project is configured.
    configured = {"mail_webhook_token": True, "report_basic_auth": True, "model_router": True}
    assert integration["configured"] == configured and integration["access_owner"] == OWNER
    assert_message(worker.owner.get("/api/v1/latestReports"), reports_pb.LatestReports)
    assert_message(worker.owner.get("/api/v1/metricDays"), pb.ListMetricDaysResponse)
