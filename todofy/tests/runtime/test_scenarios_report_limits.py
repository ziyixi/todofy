"""Reports that cannot be computed: no stale fallback, and the cap of computations per hour."""

import json
import time
import uuid

import httpx

from tests.fakes.model_router_fake import ModelRouterFake, error_reply
from tests.runtime.harness import Worker, error_code, reason
from tests.runtime.owner_support import assert_contract

DAY = 86400
HOURLY_REPORT_CAP = 30


def _stamp(timestamp: int) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(timestamp))


def test_without_a_fresh_report_a_failed_run_is_503_even_with_an_older_row(
    worker: Worker, gemini: ModelRouterFake
) -> None:
    now = int(time.time())
    worker.d1(
        "INSERT INTO summaries (event_id, created_at, subject, summary, model)"
        f" VALUES ('{uuid.uuid4()}', {now - 3600}, 's', '合成摘要', 'model-a')"
    )
    for _ in range(8):
        gemini.queue_generate(error_reply(500))

    missing = worker.report("/api/summary")
    assert (missing.status_code, error_code(missing)) == (503, "unavailable")

    old = now - 3 * DAY
    stored = {
        "summary": "三天前的摘要",
        "task_count": 1,
        "time_window_hours": 24,
        "status": "ok",
        "model": "model-a",
        "computed_at": _stamp(old),
        "window_start": _stamp(old - DAY),
        "window_end": _stamp(old),
    }
    payload = json.dumps(stored, ensure_ascii=False).replace("'", "''")
    worker.d1(
        "INSERT INTO daily_reports (kind, top_n, day, status, payload_json, model, task_count, window_start,"
        f" window_end, computed_at) VALUES ('summary', 0, '{_stamp(old)[:10]}', 'ok', '{payload}', 'model-a', 1,"
        f" {old - DAY}, {old}, {old})"
    )

    # The newsletter reads only the HTTP status: a three-day-old report must not look current.
    response = worker.report("/api/summary")
    assert (response.status_code, error_code(response)) == (503, "unavailable")
    assert_contract(response, "/api/summary")


def test_report_computations_are_capped_per_hour_and_a_refusal_is_not_stored(
    worker: Worker, gemini: ModelRouterFake
) -> None:
    left = 3600 - int(time.time()) % 3600
    if left < 30:  # the count is per UTC hour
        time.sleep(left + 1)

    def recompute(request_id: str) -> httpx.Response:
        return worker.post_owner("/api/v1/latestReports:recompute", {"kind": "summary", "request_id": request_id})

    for _ in range(HOURLY_REPORT_CAP + 1):
        request_id = str(uuid.uuid4())
        response = recompute(request_id)
        if response.status_code != 200:
            break
    assert gemini.calls()
    # AIP-155: only a computed report is replayed; a refusal releases the request_id (RecomputeReportRequest).
    for refused in (response, recompute(request_id)):
        assert (refused.status_code, reason(refused)) == (429, "RATE_LIMITED")
        assert 0 < int(refused.headers["retry-after"]) <= 3600
        stored = worker.d1(f"SELECT count(*) AS n FROM owner_actions WHERE action_request_id = '{request_id}'")
        assert stored == [{"n": 0}]
