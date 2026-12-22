"""Independent persisted model routes and immutable completed mail history."""

import uuid

from tests.core_constants import SUMMARY_RANGE
from tests.fakes.model_router_fake import ModelCall, ModelRouterFake
from tests.runtime.harness import Worker, mail_event

EMAIL_ROUTE = "gemini-3.5-flash-lite"
REPORT_ROUTE = "gemini-3.8-flash"
SOL_ROUTE = "gpt-6.1-sol"
API_SOL_ROUTE = "openai/gpt-6.1-sol"


def arrive(worker: Worker) -> str:
    identifier, body = mail_event()
    assert worker.post_event(body).status_code == 204
    return identifier


def settings(worker: Worker) -> dict:
    response = worker.owner.get("/api/v1/modelSettings")
    assert response.status_code == 200, response.text
    return response.json()["settings"]


def update(worker: Worker, current: dict, **values) -> dict:
    response = worker.owner.patch(
        "/api/v1/modelSettings",
        params={"request_id": str(uuid.uuid4()), "etag": current["etag"]},
        json={key: value for key, value in (current | values).items() if key not in {"name", "etag"}},
        headers=worker.csrf_headers(),
    )
    assert response.status_code == 200, response.text
    return response.json()


def test_initial_routes_are_independent_saved_settings(worker: Worker, gemini: ModelRouterFake):
    selected = settings(worker)
    assert selected["email_model"] == EMAIL_ROUTE and selected["report_model"] == REPORT_ROUTE
    identifier = arrive(worker)
    event = worker.wait_event(identifier, {"complete"})
    [call] = gemini.calls_mentioning(identifier)
    assert call.requested_model == EMAIL_ROUTE and event["summary_model"] == "model-a"
    budget = worker.overview()["gemini"]
    assert (budget["email_models"], budget["models"]) == ([EMAIL_ROUTE], [REPORT_ROUTE])
    assert budget["reserved_tokens"] == 0 and budget["used_tokens"] > 0


def recompute(worker: Worker, kind: str, **fields: object) -> None:
    body = {"kind": kind, "request_id": str(uuid.uuid4())} | fields
    response = worker.post_owner("/api/v1/latestReports:recompute", body)
    assert response.status_code == 200, response.text


def report_calls(gemini: ModelRouterFake) -> list[ModelCall]:
    return [call for call in gemini.calls() if call.system == SUMMARY_RANGE or call.response_schema is not None]


def test_reports_use_the_saved_report_route(worker: Worker, gemini: ModelRouterFake):
    worker.wait_event(arrive(worker), {"complete"})
    recompute(worker, "summary")
    for top_n in (5, 10):
        recompute(worker, "recommendation", top_n=top_n)
    calls = report_calls(gemini)
    assert [call.requested_model for call in calls] == [REPORT_ROUTE] * 3
    assert [(call.response_schema or {}).get("maxItems") for call in calls] == [None, 5, 10]


def test_selecting_sol_changes_future_mail_but_preserves_completed_history(worker: Worker, gemini: ModelRouterFake):
    identifier = arrive(worker)
    old = worker.wait_event(identifier, {"complete"})
    chosen = update(worker, settings(worker), email_model=SOL_ROUTE)
    assert chosen["email_model"] == SOL_ROUTE and chosen["report_model"] == REPORT_ROUTE
    gemini.reset()
    next_id = arrive(worker)
    assert worker.wait_event(next_id, {"complete"})["summary_model"] == SOL_ROUTE
    assert [call.requested_model for call in gemini.calls_mentioning(next_id)] == [SOL_ROUTE]
    unchanged = worker.event(identifier)
    assert (unchanged["summary"], unchanged["summary_model"]) == (old["summary"], old["summary_model"])
    assert gemini.calls_mentioning(identifier) == []


def test_saved_openai_api_routes_survive_restart_and_drive_mail_reports_and_recommendations(
    worker: Worker, gemini: ModelRouterFake
):
    chosen = update(worker, settings(worker), email_model=API_SOL_ROUTE, report_model=API_SOL_ROUTE)
    worker.crash_and_restart()
    assert settings(worker) == chosen
    identifier = arrive(worker)
    assert worker.wait_event(identifier, {"complete"})["summary_model"] == API_SOL_ROUTE
    assert [call.requested_model for call in gemini.calls_mentioning(identifier)] == [API_SOL_ROUTE]
    recompute(worker, "summary")
    recompute(worker, "recommendation", top_n=5)
    assert [call.requested_model for call in report_calls(gemini)] == [API_SOL_ROUTE] * 2
    budget = worker.overview()["gemini"]
    assert budget["used_tokens"] > 0 and budget["reserved_tokens"] == 0
    assert budget["email_models"] == [API_SOL_ROUTE] and budget["models"] == [API_SOL_ROUTE]


def test_model_settings_reject_stale_etag_and_unknown_catalog_route(worker: Worker):
    initial = settings(worker)
    changed = update(worker, initial, report_model=SOL_ROUTE)
    response = worker.owner.patch(
        "/api/v1/modelSettings",
        params={"request_id": str(uuid.uuid4()), "etag": initial["etag"]},
        json={key: value for key, value in initial.items() if key not in {"name", "etag"}},
        headers=worker.csrf_headers(),
    )
    assert response.status_code == 409, response.text
    unknown = worker.owner.patch(
        "/api/v1/modelSettings",
        params={"request_id": str(uuid.uuid4()), "etag": changed["etag"]},
        json={
            key: value
            for key, value in (changed | {"email_model": "models/not-configured"}).items()
            if key not in {"name", "etag"}
        },
        headers=worker.csrf_headers(),
    )
    assert unknown.status_code == 400
    assert settings(worker) == changed


def test_masked_update_preserves_identity_and_etag_outside_resource_mask(worker: Worker):
    current = settings(worker)
    response = worker.owner.patch(
        "/api/v1/modelSettings",
        params={"request_id": str(uuid.uuid4()), "etag": current["etag"], "update_mask": "email_model"},
        json={"email_model": SOL_ROUTE, "report_model": SOL_ROUTE},
        headers=worker.csrf_headers(),
    )
    assert response.status_code == 200, response.text
    changed = response.json()
    assert changed["email_model"] == SOL_ROUTE and changed["report_model"] == current["report_model"]
