"""Todofy's Mail entry end to end in workerd: a Worker bound to the gateway's ``Mail`` entrypoint, as Tasks and the
Personal MCP bind it, reaches the real TodofyCore and D1 through the shared transcoder (gateway/worker/src/mail.ts,
runtime/mail.py). Every answer is read strictly as its todofy.mail.v1 message. Synthetic mail only."""

import json
import time
import uuid
from datetime import UTC, datetime
from typing import Any

import httpx
from ziyixi_proto.todofy.mail.v1 import mail_service_pb as pb
from ziyixi_proto.wire_json import from_wire

from tests.runtime.ops_support import OpsStack
from tests.runtime.owner_support import event_row, seed

DAY = 86_400


def seed_mail(stack: OpsStack, event_id: str, received: int, summary: str, **columns: Any) -> None:
    row = {"event_id": event_id, "created_at": received + 30, "subject": "合成主题", "summary": summary, "model": "m"}
    seed(stack, "mail_events", [event_row(event_id, "complete", received)])
    seed(stack, "summaries", [row | columns])


def answer(response: httpx.Response, cls: type) -> Any:
    assert response.status_code == 200, response.text
    return from_wire(cls, response.json(), strict=True).message


def refusal(response: httpx.Response) -> tuple[int, str, str]:
    error = response.json()["error"]
    [info] = [detail for detail in error["details"] if detail["@type"] == "type.googleapis.com/google.rpc.ErrorInfo"]
    assert info["domain"] == "todofy.ziyixi.science", info
    return response.status_code, error["status"], info["reason"]


def test_pending_mail_is_listed_read_converted_and_deleted(stack: OpsStack) -> None:
    now = int(time.time())
    first, second, converted = (str(uuid.uuid4()) for _ in range(3))
    seed_mail(stack, first, now - 3 * DAY, "第一封合成邮件。\n\n细节。")
    seed_mail(stack, second, now - 3600, "第二封合成邮件。")
    seed_mail(stack, converted, now - 2 * DAY, "已转成任务。", task_id="task-0", triaged_at=now - DAY)

    page = answer(stack.hooks.get("/rw/api/mail/v1/mailItems", params={"page_size": 1}), pb.ListMailItemsResponse)
    assert [item.id for item in page.mail_items] == [second] and page.next_page_token
    rest = stack.hooks.get("/rw/api/mail/v1/mailItems", params={"page_token": page.next_page_token})
    [item] = answer(rest, pb.ListMailItemsResponse).mail_items
    assert (item.id, item.title, item.brief, item.pending, item.summary) == (
        first,
        "合成主题",
        "第一封合成邮件。",
        True,
        "",
    )

    read = answer(stack.hooks.get(f"/rw/api/mail/v1/mailItems/{first}"), pb.MailItem)
    assert read.summary == "第一封合成邮件。\n\n细节。" and read.etag == item.etag
    inbox = answer(stack.hooks.get("/rw/api/mail/v1/mailInbox"), pb.MailInbox)
    assert (inbox.pending_count, inbox.carryover_count) == (2, 1)

    mark = f"/rw/api/mail/v1/mailItems/{first}:markConverted"
    stale = stack.hooks.post(mark, json={"etag": "stale", "task_id": "task-1"})
    assert refusal(stale) == (409, "ABORTED", "ETAG_MISMATCH")
    done = answer(stack.hooks.post(mark, json={"etag": item.etag, "task_id": "task-1"}), pb.MailItem)
    assert (done.task_id, done.pending) == ("task-1", False)
    assert answer(stack.hooks.post(mark, json={"etag": item.etag, "task_id": "task-1"}), pb.MailItem) == done
    other = stack.hooks.post(mark, json={"etag": item.etag, "task_id": "task-2"})
    assert refusal(other) == (400, "FAILED_PRECONDITION", "NOT_PENDING")
    [row] = stack.d1(
        f"SELECT task_id, category_id, triaged_at IS NOT NULL AS triaged FROM summaries WHERE event_id = '{first}'"
    )
    assert row == {"task_id": "task-1", "category_id": None, "triaged": 1}

    deleted = stack.hooks.post("/rw/api/mail/v1/mailItems:deleteSummaries", json={"event_ids": [second, converted]})
    assert answer(deleted, pb.DeleteMailSummariesResponse) == pb.DeleteMailSummariesResponse(
        deleted_event_ids=(second,), kept_event_ids=(converted,)
    )
    assert stack.d1("SELECT count(*) AS n FROM mail_events") == [{"n": 3}]
    assert answer(stack.hooks.get("/rw/api/mail/v1/mailItems"), pb.ListMailItemsResponse).mail_items == ()
    missing = stack.hooks.get(f"/rw/api/mail/v1/mailItems/{second}")
    assert refusal(missing) == (404, "NOT_FOUND", "NOT_FOUND")


def test_readiness_moves_past_every_transition_to_the_pending_mail(stack: OpsStack) -> None:
    baseline = answer(
        stack.hooks.get("/rw/api/mail/v1/mailItems:pollReady", params={"baseline": "true"}), pb.PollMailReadyResponse
    )
    ready = str(uuid.uuid4())
    seed_mail(stack, ready, int(time.time()), "就绪的合成邮件。")
    stack.d1(
        f"INSERT INTO event_transitions (event_id, at, to_state, actor) VALUES ('{ready}', 1, 'complete', 'worker')"
    )
    polled = stack.hooks.get("/rw/api/mail/v1/mailItems:pollReady", params={"cursor": baseline.cursor})
    page = answer(polled, pb.PollMailReadyResponse)
    assert [item.event_id for item in page.mail_items] == [ready] and int(page.cursor) > int(baseline.cursor)
    # The next transition can arrive after the first response. Its ID must still be ahead of the cursor.
    following = str(uuid.uuid4())
    seed_mail(stack, following, int(time.time()), "下一封就绪的合成邮件。")
    stack.d1(
        f"INSERT INTO event_transitions (event_id, at, to_state, actor) VALUES ('{following}', 2, 'complete', 'worker')"
    )
    resumed = stack.hooks.get("/rw/api/mail/v1/mailItems:pollReady", params={"cursor": page.cursor})
    next_page = answer(resumed, pb.PollMailReadyResponse)
    assert [item.event_id for item in next_page.mail_items] == [following]
    assert int(next_page.cursor) > int(page.cursor)

    ahead = stack.hooks.get("/rw/api/mail/v1/mailItems:pollReady", params={"cursor": "9223372036854775807"})
    assert refusal(ahead) == (400, "FAILED_PRECONDITION", "CURSOR_RESET_REQUIRED")


def test_the_day_counts_and_a_batch_answers_the_kept_mail(stack: OpsStack) -> None:
    now = int(time.time())
    start = {"start_time": f"{datetime.fromtimestamp(now - 7200, UTC):%FT%TZ}"}
    before = answer(stack.hooks.get("/ro/api/mail/v1/mailItems:count", params=start), pb.CountMailItemsResponse)
    done, tasked, gone = (str(uuid.uuid4()) for _ in range(3))
    seed_mail(stack, done, now - 3600, "今天的合成邮件。", brief="今天的合成邮件。")
    seed_mail(stack, tasked, now - 1800, "成了任务的合成邮件。", task_id="task-9", triaged_at=now)
    unread = [("failed_summary", now - 60), ("pending", now - 30)]
    seed(stack, "mail_events", [event_row(str(uuid.uuid4()), state, received) for state, received in unread])
    report = {"kind": "summary", "top_n": 0, "day": "2026-12-01", "status": "ok", "payload_json": "{}", "model": "m"}
    window = {"task_count": 42, "window_start": 1, "window_end": 2, "computed_at": now - 600}
    seed(stack, "daily_reports", [report | window])
    day = answer(stack.hooks.get("/ro/api/mail/v1/mailItems:count", params=start), pb.CountMailItemsResponse)
    assert (day.received_count - before.received_count, day.summarized_count - before.summarized_count) == (4, 2)
    assert (day.failed_count, day.waiting_count, day.converted_count) == (1, 1, 1)
    assert (day.summary_median_seconds, day.report_mail_count) == (30, 42)
    early = {"start_time": f"{datetime.fromtimestamp(now - 9 * DAY, UTC):%FT%TZ}"}
    assert refusal(stack.hooks.get("/ro/api/mail/v1/mailItems:count", params=early))[0] == 400

    names = [f"mailItems/{event_id}" for event_id in (tasked, gone, done)]
    batch = stack.hooks.get("/ro/api/mail/v1/mailItems:batchGet", params={"names": names})
    items = answer(batch, pb.BatchGetMailItemsResponse).mail_items
    assert [(item.id, item.brief, item.pending, item.task_id) for item in items] == [
        (tasked, "成了任务的合成邮件。", False, "task-9"),
        (done, "今天的合成邮件。", True, ""),
    ]
    assert refusal(stack.hooks.get("/ro/api/mail/v1/mailItems:batchGet"))[0] == 400


def test_a_read_binding_reads_and_cannot_write(stack: OpsStack) -> None:
    event_id = str(uuid.uuid4())
    seed_mail(stack, event_id, int(time.time()) - 60, "只读的合成邮件。")
    item = answer(stack.hooks.get(f"/ro/api/mail/v1/mailItems/{event_id}"), pb.MailItem)
    for path, body in (
        (f"/ro/api/mail/v1/mailItems/{event_id}:markConverted", {"etag": item.etag, "task_id": "task-1"}),
        ("/ro/api/mail/v1/mailItems:deleteSummaries", {"event_ids": [event_id]}),
    ):
        response = stack.hooks.post(path, content=json.dumps(body))
        assert refusal(response) == (403, "PERMISSION_DENIED", "FORBIDDEN"), path
    [row] = stack.d1(f"SELECT triaged_at FROM summaries WHERE event_id = '{event_id}'")
    assert row == {"triaged_at": None}


def test_a_triage_binding_lists_what_needs_action_and_dismisses_the_rest(stack: OpsStack) -> None:
    receipt, bill = str(uuid.uuid4()), str(uuid.uuid4())
    now = int(time.time())
    seed_mail(stack, receipt, now - 120, "订单已付款，无需操作。", brief="订单已付款，无需操作。")
    seed_mail(stack, bill, now - 60, "需在周五前补缴40元。", brief="需在周五前补缴40元。")

    listed = answer(stack.hooks.get("/tr/api/mail/v1/mailItems"), pb.ListMailItemsResponse).mail_items
    flags = {item.id: item.needs_action for item in listed if item.id in (receipt, bill)}
    assert flags == {receipt: False, bill: True}
    acting = stack.hooks.get("/tr/api/mail/v1/mailItems", params={"needs_action_only": "true", "page_size": 50})
    ids = [item.id for item in answer(acting, pb.ListMailItemsResponse).mail_items]
    assert bill in ids and receipt not in ids
    before = answer(stack.hooks.get("/tr/api/mail/v1/mailInbox"), pb.MailInbox)
    assert before.needs_action_count == before.pending_count - 1

    for path, body in (
        (f"/tr/api/mail/v1/mailItems/{bill}:markConverted", {"etag": "e", "task_id": "task-1"}),
        ("/tr/api/mail/v1/mailItems:deleteSummaries", {"event_ids": [bill]}),
    ):
        assert refusal(stack.hooks.post(path, content=json.dumps(body))) == (403, "PERMISSION_DENIED", "FORBIDDEN")
    dismissed = stack.hooks.post("/tr/api/mail/v1/mailItems:dismiss", json={"event_ids": [receipt]})
    assert answer(dismissed, pb.DismissMailItemsResponse) == pb.DismissMailItemsResponse(dismissed_event_ids=(receipt,))
    after = answer(stack.hooks.get("/tr/api/mail/v1/mailInbox"), pb.MailInbox)
    assert (after.pending_count, after.needs_action_count) == (before.pending_count - 1, before.needs_action_count)
    kept = answer(stack.hooks.get(f"/tr/api/mail/v1/mailItems/{receipt}"), pb.MailItem)
    assert (kept.pending, kept.summary) == (False, "订单已付款，无需操作。")
    readonly = stack.hooks.post("/ro/api/mail/v1/mailItems:dismiss", content=json.dumps({"event_ids": [bill]}))
    assert refusal(readonly) == (403, "PERMISSION_DENIED", "FORBIDDEN")
