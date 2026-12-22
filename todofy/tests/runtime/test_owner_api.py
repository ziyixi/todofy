"""Owner API (todofy.ui.v1) reads and write validation against real D1, with every answer read strictly by the
generated Python code. Rows are seeded straight into D1 with processing paused, so the coordinator never touches
them.
"""

import base64
import json
import time
from typing import Any
from urllib.parse import quote

import pytest
from ziyixi_proto.todofy.ui.v1 import mail_event_pb, reports_pb, status_pb
from ziyixi_proto.todofy.ui.v1 import todofy_ui_service_pb as pb

from tests.runtime.harness import WEBHOOK_TOKEN, Worker, sha256_hex
from tests.runtime.owner_support import (
    assert_message,
    assert_private,
    assert_status,
    csrf_headers,
    event_row,
    seed,
)

NOW = int(time.time())
HOUR = 3600
DAY = 24 * HOUR


def eid(n: int) -> str:
    return f"f8c1e9a0-1a98-4fb8-8ca1-4c0a3e71{n:04d}"


PENDING, FAILED, UNKNOWN, AGED, DONE = eid(1), eid(2), eid(3), eid(4), eid(5)
TIED = [eid(10 + n) for n in range(5)]
OTHER_SOURCE = eid(99)
EVENTS = [
    event_row(PENDING, "pending", NOW - 60),
    event_row(FAILED, "failed_summary", NOW - 120, last_error_code="summary_failed", attempt_count=12),
    event_row(UNKNOWN, "todo_unknown", NOW - 180, last_error_code="todo_result_unknown", next_attempt_at=NOW + 100),
    event_row(AGED, "summarized", NOW - 7 * HOUR, next_attempt_at=NOW + HOUR, last_error_code="todoist_rate_limited"),
    event_row(DONE, "complete", NOW - 8 * HOUR, task_id="6X7rM8997g3RQmvh"),
    *[event_row(event_id, "complete", NOW - 2 * DAY, task_id=str(n), imported=1) for n, event_id in enumerate(TIED)],
    event_row(OTHER_SOURCE, "failed_summary", NOW - 60, source_id="another-source"),
]
RECENT_ORDER = [PENDING, FAILED, UNKNOWN, AGED, DONE, *sorted(TIED, reverse=True)]
LEGACY_KEY = "legacy:abc-123"
LEGACY_TEXT = [
    {"event_id": DONE, "created_at": NOW - DAY, "text": "旧邮件全文\nline 2", "expires_at": None},
    {"event_id": LEGACY_KEY, "created_at": NOW - DAY, "text": "imported only", "expires_at": NOW + DAY},
    {"event_id": TIED[0], "created_at": NOW - DAY, "text": "expired", "expires_at": NOW - 1},
]


def _day(offset: int) -> str:
    return time.strftime("%Y-%m-%d", time.gmtime(NOW - offset * DAY))


@pytest.fixture(scope="module")
def api_worker(paused_stack: Worker) -> Worker:
    seed(paused_stack, "mail_events", EVENTS)
    seed(paused_stack, "legacy_mail_text", LEGACY_TEXT)
    return paused_stack


def _id(item: dict[str, Any]) -> str:
    return item["name"].removeprefix("mailEvents/")


def _pages(worker: Worker, **params: Any) -> list[dict[str, Any]]:
    """Walk a listing with its page tokens; every page must be a ListMailEventsResponse."""
    items, token = [], None
    while True:
        response = worker.owner.get("/api/v1/mailEvents", params=params | ({"page_token": token} if token else {}))
        page = assert_message(response, pb.ListMailEventsResponse)
        assert len(page.get("mail_events", [])) <= params.get("page_size", 50)
        items += page.get("mail_events", [])
        token = page.get("next_page_token")
        if not token:
            return items


def test_recent_pages_walk_every_event_newest_first(api_worker: Worker) -> None:
    items = _pages(api_worker, page_size=2)
    assert [_id(item) for item in items] == RECENT_ORDER
    assert _pages(api_worker) == items
    by_id = {_id(item): item for item in items}
    assert by_id[PENDING]["next_attempt_time"] == by_id[PENDING]["receive_time"]  # due since arrival
    assert "next_attempt_time" not in by_id[UNKNOWN]  # an older task row: nothing looks its task up any more
    assert "next_attempt_time" not in by_id[FAILED] and "next_attempt_time" not in by_id[DONE]
    assert by_id[DONE]["task_id"] == "6X7rM8997g3RQmvh" and "task_id" not in by_id[PENDING]
    assert "error_code" not in by_id[PENDING] and by_id[FAILED]["error_code"] == "summary_failed"
    assert by_id[TIED[0]]["imported"] is True and "imported" not in by_id[PENDING]
    assert {_id(item) for item in items if item.get("attention")} == {FAILED, UNKNOWN, AGED}


def test_state_filter_and_attention_list(api_worker: Worker) -> None:
    complete = _pages(api_worker, filter="state = COMPLETE", page_size=4)
    assert [_id(item) for item in complete] == [DONE, *sorted(TIED, reverse=True)]
    assert _pages(api_worker, filter="state=COMPLETE") == complete
    attention = _pages(api_worker, filter="attention = true", page_size=1)
    assert [_id(item) for item in attention] == [AGED, UNKNOWN, FAILED]  # oldest first


def _stamp(seconds: int) -> str:
    return time.strftime('"%Y-%m-%dT%H:%M:%SZ"', time.gmtime(seconds))


def test_a_list_keeps_to_the_time_it_is_asked_for(api_worker: Worker) -> None:
    span = f"receive_time >= {_stamp(NOW - 7 * HOUR)} AND receive_time < {_stamp(NOW - 60)}"
    assert [_id(item) for item in _pages(api_worker, filter=span, page_size=1)] == [FAILED, UNKNOWN, AGED]
    failed = _pages(api_worker, filter=f"state = FAILED_SUMMARY AND {span}")
    assert [_id(item) for item in failed] == [FAILED]
    waiting = _pages(api_worker, filter=f"attention = true receive_time < {_stamp(NOW - 120)}", page_size=1)
    assert [_id(item) for item in waiting] == [AGED, UNKNOWN]


def test_the_days_count_every_event_by_state(api_worker: Worker) -> None:
    for zone in ("", "America/Los_Angeles", "Asia/Shanghai"):
        response = api_worker.owner.get("/api/v1/mailEvents:summarize", params={"time_zone": zone} if zone else {})
        answer = assert_message(response, pb.SummarizeMailEventsResponse)
        assert answer["start_time"] == time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(NOW - 2 * DAY))
        days = answer["days"]
        assert [day["day"] for day in days] == sorted({day["day"] for day in days})
        assert sum(day.get("complete_count", 0) for day in days) == 1 + len(TIED)
        assert sum(day.get("attention_count", 0) for day in days) == 3
        active = [day.get("active_counts", {}) for day in days]
        for state in ("pending", "failed_summary", "todo_unknown", "summarized"):
            assert sum(counts.get(f"{state}_count", 0) for counts in active) == 1


def test_the_hours_of_a_short_stretch_replace_its_days(api_worker: Worker) -> None:
    def at(seconds: int) -> str:
        return _stamp(seconds).strip('"')

    stretch = {"hours_start_time": at(NOW - 8 * HOUR), "hours_end_time": at(NOW + HOUR)}
    response = api_worker.owner.get("/api/v1/mailEvents:summarize", params=stretch)
    assert assert_message(response, pb.SummarizeMailEventsResponse) == {
        "hours": [
            {"start_time": at(NOW - 8 * HOUR), "active_counts": {}, "complete_count": 1},
            {"start_time": at(NOW - 7 * HOUR), "active_counts": {"summarized_count": 1}},
            {
                "start_time": at(NOW - HOUR),
                "active_counts": {"pending_count": 1, "todo_unknown_count": 1, "failed_summary_count": 1},
            },
        ]
    }


@pytest.mark.parametrize("query", ["time_zone=Mars%2FBase", "time_zone=" + "A" * 65, "filter=state%20%3D%20COMPLETE"])
def test_invalid_day_queries_get_bad_request(api_worker: Worker, query: str) -> None:
    assert_status(api_worker.owner.get(f"/api/v1/mailEvents:summarize?{query}"), 400, "BAD_REQUEST")


@pytest.mark.parametrize(
    "query",
    [
        "hours_start_time=2026-09-28T00:00:00Z",
        "hours_end_time=2026-09-28T00:00:00Z",
        "hours_start_time=2026-09-28T00:00:00Z&hours_end_time=2026-09-28T00:00:00Z",
        "hours_start_time=2026-09-28T00:00:00Z&hours_end_time=2026-09-30T02:00:01Z",
    ],
)
def test_hours_need_both_ends_of_a_stretch_of_two_days(api_worker: Worker, query: str) -> None:
    assert_status(api_worker.owner.get(f"/api/v1/mailEvents:summarize?{query}"), 400, "BAD_REQUEST")


def test_list_rows_carry_the_subject_and_the_brief_only(api_worker: Worker) -> None:
    rows = api_worker.owner.get("/api/v1/mailEvents").json()["mail_events"]
    allowed = {
        "name",
        "state",
        "error_code",
        "attempt_count",
        "task_id",
        "receive_time",
        "update_time",
        "next_attempt_time",
        "attention",
        "imported",
        "subject",
        "brief",
    }
    assert all(set(row) <= allowed for row in rows)


def test_list_and_get_views_follow_aip_157(api_worker: Worker) -> None:
    [listed] = [item for item in _pages(api_worker) if _id(item) == UNKNOWN]
    assert _pages(api_worker, view="basic") == _pages(api_worker)
    basic = api_worker.owner.get(f"/api/v1/mailEvents/{UNKNOWN}", params={"view": "basic"})
    assert assert_message(basic, mail_event_pb.MailEvent) == listed
    full = assert_message(api_worker.owner.get(f"/api/v1/mailEvents/{UNKNOWN}"), mail_event_pb.MailEvent)
    assert full == assert_message(
        api_worker.owner.get(f"/api/v1/mailEvents/{UNKNOWN}", params={"view": "full"}), mail_event_pb.MailEvent
    )
    assert {"etag", "version", "allowed_actions"} <= set(full) and full.items() >= listed.items()


def test_page_size_follows_aip_158(api_worker: Worker) -> None:
    assert len(_pages(api_worker, page_size=1000)) == len(RECENT_ORDER)  # read as 100
    page = assert_message(
        api_worker.owner.get("/api/v1/mailEvents", params={"page_size": 1}), pb.ListMailEventsResponse
    )
    assert len(page["mail_events"]) == 1 and page["next_page_token"]


@pytest.mark.parametrize(
    "query",
    [
        "view=attention",
        "view=full",  # a page in full would read every event's detail (MailEventView)
        "attention=true",
        "state=pending",
        "filter=state%20%3D%20DONE",
        "filter=state%20%3D%20pending",
        "filter=attention%20%3D%20true%20AND%20state%20%3D%20PENDING",
        "filter=attention%20%3D%20false",
        "filter=invoice",
        "filter=receive_time%20%3E%20%222026-10-01T00%3A00%3A00Z%22",
        "filter=receive_time%20%3E%3D%20%22yesterday%22",
        "page_size=-1",
        "page_size=ten",
        "page_size=%EF%BC%95",  # a full-width digit
        "page_token=%21%21%21",
        "page_token=" + "A" * 1025,
        "page_token=bm90LWEtdG9rZW4",  # base64url of "not-a-token"
        "filter=a&filter=b",
        "limit=5",
    ],
)
def test_invalid_listing_queries_get_bad_request(api_worker: Worker, query: str) -> None:
    response = api_worker.owner.get(f"/api/v1/mailEvents?{query}")
    assert_status(response, 400, "BAD_REQUEST")
    assert_private(response)


def test_a_page_token_is_bound_to_its_list(api_worker: Worker) -> None:
    first = assert_message(
        api_worker.owner.get("/api/v1/mailEvents", params={"filter": "state = COMPLETE", "page_size": 1}),
        pb.ListMailEventsResponse,
    )
    token = first["next_page_token"]
    other = api_worker.owner.get("/api/v1/mailEvents", params={"page_token": token, "page_size": 1})
    assert_status(other, 400, "BAD_REQUEST")
    same = api_worker.owner.get(
        "/api/v1/mailEvents", params={"filter": "state = COMPLETE", "page_token": token, "page_size": 9}
    )
    assert len(assert_message(same, pb.ListMailEventsResponse)["mail_events"]) == len(TIED)


def test_legacy_text_is_served_until_it_expires(api_worker: Worker) -> None:
    response = api_worker.owner.get(f"/api/v1/legacyTexts/{DONE}")
    body = assert_message(response, mail_event_pb.LegacyText)
    assert (body["text"], "expire_time" in body, body["name"]) == ("旧邮件全文\nline 2", False, f"legacyTexts/{DONE}")
    assert_private(response)

    # An imported cache row without an event stays in D1 only (its `legacy:` key is outside AIP-122's IDs).
    imported = api_worker.owner.get(f"/api/v1/legacyTexts/{quote(LEGACY_KEY, safe='')}")
    assert_status(imported, 404, "NOT_FOUND")

    for key in (TIED[0], PENDING, "legacy%3A", "not-an-id", "legacy%3Aa%252Fb"):
        missing = api_worker.owner.get(f"/api/v1/legacyTexts/{key}")
        assert_status(missing, 404, "NOT_FOUND")

    # The event offers the text exactly when the method above would serve it.
    offered = {
        event_id: api_worker.owner.get(f"/api/v1/mailEvents/{event_id}").json().get("legacy_text")
        for event_id in (DONE, TIED[0], PENDING)
    }
    assert offered == {DONE: f"legacyTexts/{DONE}", TIED[0]: None, PENDING: None}


def test_a_legacy_text_near_the_d1_row_limit_is_served(api_worker: Worker) -> None:
    # 632,000 three-byte characters (~1.9 MB), built in SQL so the command stays short.
    key = "f8c1e9a0-1a98-4fb8-8ca1-4c0a3e72aaaa"  # an event's ID: the only legacy texts the API serves
    api_worker.d1(
        "INSERT INTO legacy_mail_text (event_id, created_at, text, expires_at)"
        f" VALUES ('{key}', {NOW - DAY}, replace(hex(zeroblob(316000)), '0', '邮'), NULL)"
    )
    response = api_worker.owner.get(f"/api/v1/legacyTexts/{key}")
    body = assert_message(response, mail_event_pb.LegacyText)
    assert len(body["text"]) == 632_000 and set(body["text"]) == {"邮"}
    assert_private(response)


def test_integration_reports_presence_never_values(api_worker: Worker) -> None:
    response = api_worker.owner.get("/api/v1/integration")
    body = assert_message(response, status_pb.Integration)
    assert body["public_host"] == "localhost"
    assert body["hooks_hosts"] == ["todofy-hooks.localhost"]
    assert body["mail_source_id"] == "mail-hero-personal"
    assert body["configured"]["mail_webhook_token"] is True and sha256_hex(WEBHOOK_TOKEN) not in response.text


def test_service_status_counts_active_rows_of_this_source(api_worker: Worker) -> None:
    response = api_worker.owner.get("/api/v1/serviceStatus")
    body = assert_message(response, status_pb.ServiceStatus)
    assert body["active_counts"] == {
        "pending_count": 1,
        "summarized_count": 1,
        "todo_unknown_count": 1,
        "failed_summary_count": 1,
    }
    assert body["attention_count"] == 3
    assert body["received_last_day_count"] == 5
    # Home sends the daily reminder: the two retired switches read false and no reminder is listed.
    assert body["switches"] == {"processing_paused": True} and "latest_reminder" not in body
    # The pending row is due since arrival; only pending rows are summarised.
    assert body["oldest_due_time"] == _pages(api_worker, filter="state = PENDING")[0]["receive_time"]
    assert_private(response)


def test_latest_reports_without_any_report(api_worker: Worker) -> None:
    response = api_worker.owner.get("/api/v1/latestReports")
    assert assert_message(response, reports_pb.LatestReports) == {"name": "latestReports"}


def test_metric_days_page_newest_first(api_worker: Worker) -> None:
    yesterday = time.strftime("%Y-%m-%d", time.gmtime(NOW - DAY))
    first = assert_message(
        api_worker.owner.get("/api/v1/metricDays", params={"page_size": 2}), pb.ListMetricDaysResponse
    )
    names = [day["name"] for day in first["metric_days"]]
    assert names == [f"metricDays/{yesterday}", f"metricDays/{_day(2)}"]
    assert all(day.get("recorded") is None for day in first["metric_days"])  # nothing counted yet
    second = api_worker.owner.get("/api/v1/metricDays", params={"page_size": 2, "page_token": first["next_page_token"]})
    assert [day["name"] for day in assert_message(second, pb.ListMetricDaysResponse)["metric_days"]] == [
        f"metricDays/{_day(3)}",
        f"metricDays/{_day(4)}",
    ]


def test_unknown_or_malformed_event_names_are_not_found(api_worker: Worker) -> None:
    for path in ("/api/v1/mailEvents/not-a-uuid", f"/api/v1/mailEvents/{eid(4242)}"):
        response = api_worker.owner.get(path)
        assert_status(response, 404, "NOT_FOUND")
        assert_private(response)
    dotted = api_worker.owner.get("/api/v1/mailEvents/%2E%2E")
    assert dotted.status_code in (400, 404), dotted.text


@pytest.mark.parametrize(
    "body",
    [
        b"not json",
        b"[]",
        b'{"action": "dismiss"}',
        b'{"action": "dismiss", "etag": 1}',
        b'{"action": "dismiss", "etag": "1", "request_id": "not-a-uuid"}',
        b'{"action": "dismiss", "etag": "1", "request_id": "3b0d7a52-8f0e-1a8e-9a55-2f0f6c1d9e11"}',
        b'{"action": "resend", "etag": "1"}',
        b'{"action": "task_created", "etag": "1"}',
        b'{"action": "task_created", "etag": "1", "task_id": "has space"}',
        b'{"action": "dismiss", "etag": "1", "task_id": "1"}',
        b'{"action": "dismiss", "etag": "1", "confirmed": true}',
        b'{"action": "dismiss", "etag": "1", "version": 1}',
    ],
)
def test_invalid_reconcile_bodies_get_bad_request(api_worker: Worker, body: bytes) -> None:
    headers = csrf_headers() | {"content-type": "application/json"}
    response = api_worker.owner.post(f"/api/v1/mailEvents/{UNKNOWN}:reconcile", headers=headers, content=body)
    assert_status(response, 400, "BAD_REQUEST")


@pytest.mark.parametrize(
    "body",
    [
        b'{"name": "latestReports", "kind": "summary", "top_n": 3}',
        b'{"name": "latestReports", "kind": "recommendation", "top_n": 11}',
        b'{"name": "latestReports", "kind": "recommendation", "top_n": "3"}',
        b'{"name": "latestReports", "kind": "digest"}',
        b'{"name": "latestReports"}',
        b'{"name": "elsewhere", "kind": "summary"}',
    ],
)
def test_invalid_recompute_bodies_get_bad_request(api_worker: Worker, body: bytes) -> None:
    headers = csrf_headers() | {"content-type": "application/json"}
    response = api_worker.owner.post("/api/v1/latestReports:recompute", headers=headers, content=body)
    assert_status(response, 400, "BAD_REQUEST")


# Keep last: the Worker answers before reading the body, which can upset the
# local proxy's next POST on this dev server (docs/dev-notes.md §3).
def test_oversized_owner_bodies_are_rejected(api_worker: Worker) -> None:
    headers = csrf_headers() | {"content-type": "application/json"}
    body = b'{"name": "latestReports", "kind": "summary", "request_id": "' + b"x" * (17 << 10) + b'"}'
    response = api_worker.owner.post("/api/v1/latestReports:recompute", headers=headers, content=body)
    assert_status(response, 400, "BAD_REQUEST")


def _with_cursor(token: str, cursor: dict[str, str]) -> str:
    """A page token of the same list with another cursor: page tokens are unsigned (proto/ts/page-token.ts), so a
    client can send any cursor, which TodofyCore must read as untrusted input."""
    payload = json.loads(base64.urlsafe_b64decode(token + "=" * (-len(token) % 4)))
    raw = json.dumps(payload | {"c": cursor}, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


@pytest.mark.parametrize(
    ("path", "cursor"),
    [
        ("/api/v1/metricDays", {"day": "2026-02-30"}),
        ("/api/v1/metricDays", {"day": "0001-01-01"}),
        ("/api/v1/metricDays", {"day": "2026-13-01"}),
    ],
)
def test_a_page_token_naming_no_real_day_is_bad_request(api_worker: Worker, path: str, cursor: dict[str, str]) -> None:
    # The list binds its token to no parameter, so its own token with another cursor reaches the core.
    real = assert_message(
        api_worker.owner.get("/api/v1/metricDays", params={"page_size": 1}), pb.ListMetricDaysResponse
    )
    response = api_worker.owner.get(path, params={"page_token": _with_cursor(real["next_page_token"], cursor)})
    assert_status(response, 400, "BAD_REQUEST")
    assert_private(response)
