"""Newsletter reports: daily precompute, on-demand computation, owner recompute and the newsletter contract."""

import json
import uuid

import pytest
from ziyixi_proto.todofy.ui.v1 import reports_pb
from ziyixi_proto.todofy.ui.v1 import todofy_ui_service_pb as pb

from tests.core_constants import EMPTY_WINDOW_SUMMARY, SUMMARY_RANGE
from tests.fakes.model_router_fake import ModelRouterFake, pick, text_reply
from tests.runtime.conftest import Launch
from tests.runtime.harness import (
    REPORT_PASSWORD,
    REPORT_USER,
    Worker,
    error_code,
    mail_event,
    sha256_hex,
    wait_until,
)
from tests.runtime.owner_support import assert_contract, assert_message

CREDENTIALS = ((REPORT_USER, REPORT_PASSWORD), (REPORT_USER, "the next password"))


@pytest.fixture(scope="module")
def worker(launch: Launch) -> Worker:
    # A precompute time of midnight makes today's reports due at the first alarm.
    digests = ",".join(sha256_hex(":".join(credentials)) for credentials in CREDENTIALS)
    return launch(REPORT_PRECOMPUTE_UTC="00:00", REPORT_BASIC_AUTH_SHA256=digests)


def _recompute(worker: Worker, kind: str, **fields: object) -> dict:
    """RecomputeReport (todofy.ui.v1): the report it stored."""
    body = {"kind": kind, "request_id": str(uuid.uuid4())} | fields
    response = worker.post_owner("/api/v1/latestReports:recompute", body)
    return assert_message(response, pb.RecomputeReportResponse)[kind]


def _complete_one(worker: Worker) -> str:
    event_id, body = mail_event()
    assert worker.post_event(body).status_code == 204
    worker.wait_event(event_id, {"complete"})
    return event_id


def test_precompute_stores_todays_empty_reports_without_calling_gemini(worker: Worker, gemini: ModelRouterFake) -> None:
    worker.trigger_cron()

    def stored() -> dict | None:
        latest = worker.owner.get("/api/v1/latestReports").json()
        return latest if latest.get("summary") and latest.get("recommendations") else None

    latest = wait_until(stored, 30, "precomputed reports")

    assert (latest["summary"]["status"], latest["summary"]["summary"]) == ("empty_window", EMPTY_WINDOW_SUMMARY)
    # REPORT_DEFAULT_TOP defaults to 10, the top the newsletter asks for; only it is precomputed.
    assert [(r["top_n"], r["status"], r["tasks"]) for r in latest["recommendations"]] == [(10, "empty_window", [])]
    assert gemini.calls() == []
    summary = assert_contract(worker.report("/api/summary"), "/api/summary")
    recommendation = assert_contract(worker.report("/api/recommendation", {"top": "10"}), "/api/recommendation")
    # The owner sees exactly what the newsletter gets.
    assert (summary, recommendation) == (latest["summary"], latest["recommendations"][0])
    assert_message(worker.owner.get("/api/v1/latestReports"), reports_pb.LatestReports)
    assert worker.d1("SELECT count(*) AS n FROM mail_reminders") == [{"n": 0}]


def test_owner_recompute_summarises_the_window_with_the_range_prompt(worker: Worker, gemini: ModelRouterFake) -> None:
    _complete_one(worker)

    report = _recompute(worker, "summary")

    assert (report["status"], report["model"], report["task_count"] >= 1) == ("ok", "gemini-probe", True)
    [call] = [c for c in gemini.calls() if c.system == SUMMARY_RANGE]
    assert call.response_schema is None
    assert assert_contract(worker.report("/api/summary"), "/api/summary") == report


def test_recommendation_asks_for_json_and_never_pads(worker: Worker, gemini: ModelRouterFake) -> None:
    report = _recompute(worker, "recommendation", top_n=10)

    [call] = [c for c in gemini.calls() if c.response_schema is not None]
    assert (call.response_mime_type, call.response_schema["maxItems"]) == ("application/json", 10)
    assert (report["status"], report["top_n"], [t["rank"] for t in report["tasks"]]) == ("ok", 10, [1, 2, 3])


def test_unusable_model_output_is_reported_not_passed_through(worker: Worker, gemini: ModelRouterFake) -> None:
    gemini.queue_generate(text_reply(json.dumps([pick(3, "第三项", "超过上限")])))

    report = _recompute(worker, "recommendation", top_n=2)

    assert (report["status"], report["tasks"], report["top_n"]) == ("model_output_invalid", [], 2)


def test_a_top_nobody_precomputed_is_computed_on_demand(worker: Worker, gemini: ModelRouterFake) -> None:
    report = assert_contract(worker.report("/api/recommendation", {"top": "4"}), "/api/recommendation")

    assert (report["status"], report["top_n"]) == ("ok", 4)
    [call] = [c for c in gemini.calls() if c.response_schema is not None]
    assert call.response_schema["maxItems"] == 4


def test_top_accepts_what_the_go_service_accepted(worker: Worker) -> None:
    for top, top_n in (("", 3), ("+03", 3), ("10", 10)):
        report = assert_contract(worker.report("/api/recommendation", {"top": top}), "/api/recommendation")
        assert report["top_n"] == top_n
    for top in ("0", "11", "abc", "1.5"):
        response = worker.report("/api/recommendation", {"top": top})
        assert (response.status_code, error_code(response)) == (400, "invalid_request"), top


def test_reports_need_basic_auth_and_live_only_on_the_machine_host(worker: Worker, gemini: ModelRouterFake) -> None:
    for auth in (None, ("newsletter", "wrong"), ("someone", REPORT_PASSWORD)):
        response = worker.hooks.get("/api/summary", auth=auth)
        assert (response.status_code, error_code(response)) == (401, "unauthorized")
        assert response.headers["www-authenticate"].startswith("Basic")
        assert_contract(response, "/api/summary")
    assert gemini.calls() == []
    # Both digests pass while the password is rotated; only the failures were counted.
    for auth in CREDENTIALS:
        assert worker.report("/api/summary", auth=auth).status_code == 200
    assert worker.d1("SELECT sum(count) AS n FROM auth_failures") == [{"n": 3}]
    assert worker.owner.get("/api/summary").status_code == 404
