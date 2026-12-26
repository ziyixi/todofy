"""reports.serve of GET /api/summary and /api/recommendation, through the probe in real workerd: rows from since the
latest precompute served as stored, on-demand computation, and 503 (never an old or unusable report) when that fails.
Every 200 must validate against the newsletter schemas. Basic auth is in test_scenarios_reports.py."""

import json
import time
from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

import httpx

from tests import core_constants as model_input
from tests import core_constants as prompts
from tests.core_constants import EMPTY_WINDOW_SUMMARY
from tests.fakes.model_router_fake import pick, text_reply
from tests.fakes.server import Reply
from tests.runtime.owner_support import assert_contract
from tests.runtime.reports_support import (  # noqa: F401
    NEWSLETTER,
    NOW,
    Probe,
    clean_fixture,
    idl_errors,
    probe_fixture,
)

DAY = 86_400
HOUR = 3600
PICKS = [pick(1, "续签护照", "下周到期，需要今天预约")]
TASKS = [{"rank": 1, "title": "续签护照", "reason": "下周到期，需要今天预约", "kind": "todo"}]


def get(probe: Probe, path: str, **vars: str) -> httpx.Response:
    headers = {"x-probe-vars": json.dumps(vars)} if vars else {}
    return probe.worker.hooks.get(path, headers=headers)


def seed_summaries(probe: Probe, *texts: str, age: int = HOUR) -> None:
    now = int(time.time())
    for index, text in enumerate(texts):
        probe.insert(
            "summaries",
            event_id=f"e{index}",
            created_at=now - age + index,
            subject="s",
            summary=text,
            model="m",
        )


def seed_report(probe: Probe, kind: str, top_n: int, payload: dict[str, Any], age: int) -> None:
    computed = int(time.time()) - age
    probe.insert(
        "daily_reports",
        kind=kind,
        top_n=top_n,
        day=time.strftime("%Y-%m-%d", time.gmtime(computed)),
        status=payload["status"],
        payload_json=json.dumps(payload, ensure_ascii=False),
        task_count=payload["task_count"],
        window_start=computed - 24 * HOUR,
        window_end=computed,
        computed_at=computed,
    )


def stored_summary(text: str = "旧的日报") -> dict[str, Any]:
    stamp = {"computed_at": "2026-09-26T13:30:00Z", "window_start": "2026-09-25T13:30:00Z"}
    return {
        "summary": text,
        "task_count": 2,
        "time_window_hours": 24,
        "status": "ok",
        "model": "gemini-old",
        **stamp,
        "window_end": "2026-09-26T13:30:00Z",
    }


def test_a_bad_precompute_time_waits_until_the_normal_utc_slot(probe: Probe) -> None:
    noon = NOW - 3 * HOUR
    tick = probe.call("/reports/tick", now=noon, vars={"REPORT_PRECOMPUTE_UTC": "25:70"})
    assert tick == {"next": noon + 45 * 60, "budget": []}
    assert probe.sql("SELECT day FROM daily_reports") == []


def test_tick_retries_a_refusal_and_does_not_count_yesterday_as_today(probe: Probe) -> None:
    settings = {"REPORT_PRECOMPUTE_UTC": "13:30"}
    probe.call("/reports/compute", kind="summary", now=NOW - DAY)
    refused = probe.call("/reports/tick", now=NOW, vars=settings, slots=False)
    assert refused["next"] == NOW + 600
    assert ["failure", "summary", 0, "2026-09-28"] in refused["budget"]
    assert probe.call("/reports/tick", now=NOW + 600, vars=settings)["next"] == NOW + 601
    assert probe.sql("SELECT kind, day FROM daily_reports ORDER BY day") == [
        {"kind": "summary", "day": "2026-09-27"},
        {"kind": "summary", "day": "2026-09-28"},
    ]


def test_an_unusable_recommendation_is_counted_and_replaced_in_the_same_day(probe: Probe) -> None:
    settings = {"REPORT_PRECOMPUTE_UTC": "13:30", "REPORT_DEFAULT_TOP": "5"}
    probe.call("/reports/compute", kind="summary", now=NOW)
    probe.insert("summaries", event_id="e1", created_at=NOW - HOUR, subject="s", summary="续签护照", model="m")
    probe.gemini.queue_generate(text_reply(json.dumps([pick(6, "续签护照", "第六项")])))
    refused = probe.call("/reports/tick", now=NOW, vars=settings)
    assert refused["next"] == NOW + 600
    assert ["failure", "recommendation", 5, "2026-09-28"] in refused["budget"]
    latest = "SELECT status, computed_at FROM daily_reports WHERE kind = 'recommendation' AND top_n = 5"
    assert probe.sql(latest) == [{"status": "model_output_invalid", "computed_at": NOW}]

    probe.gemini.queue_generate(text_reply(json.dumps(PICKS)))
    assert probe.call("/reports/tick", now=NOW + 600, vars=settings)["next"] == NOW + 601
    assert probe.sql(latest) == [{"status": "ok", "computed_at": NOW + 600}]
    assert probe.call("/reports/tick", now=NOW + 601, vars=settings)["next"] == NOW + DAY - 90 * 60


def test_the_day_of_a_report_is_its_end_and_only_the_right_endpoint_is_included(probe: Probe) -> None:
    for event, moment in (("prior", NOW - DAY), ("first", NOW - DAY + 1), ("last", NOW), ("future", NOW + 1)):
        probe.insert("summaries", event_id=event, created_at=moment, subject="s", summary=event, model="m")
    probe.gemini.queue_generate(text_reply("合成日报"))
    data = probe.call("/reports/compute", kind="summary", now=NOW, budget_ms=30_000)
    assert data["report"]["task_count"] == 2
    [call] = probe.gemini.calls()
    assert call.user == model_input.user_turn(prompts.report_input(["first", "last"]))
    assert probe.sql("SELECT day, window_start, window_end FROM daily_reports") == [
        {"day": "2026-09-28", "window_start": NOW - DAY, "window_end": NOW}
    ]


def test_empty_window_needs_no_model_and_keeps_the_go_sentence(probe):
    response = get(probe, "/api/summary")
    body = assert_contract(response, "/api/summary")
    assert response.headers["content-type"].split(";")[0] == "application/json"
    assert (body["status"], body["task_count"], body["summary"], body["model"]) == (
        "empty_window",
        0,
        EMPTY_WINDOW_SUMMARY,
        "",
    )
    recommendation = assert_contract(get(probe, "/api/recommendation?top=10"), "/api/recommendation")
    assert (recommendation["status"], recommendation["tasks"], recommendation["top_n"]) == ("empty_window", [], 10)
    assert probe.gemini.calls() == []


def test_summary_is_computed_on_demand_then_served_from_the_stored_row(probe):
    seed_summaries(probe, "报税截止 10 月 15 日", "护照下周到期")
    probe.gemini.queue_generate(text_reply("今日重点：报税与护照。", tokens=321))
    first = assert_contract(get(probe, "/api/summary"), "/api/summary")
    assert (first["status"], first["task_count"], first["summary"]) == ("ok", 2, "今日重点：报税与护照。")
    assert first["model"] == "gemini-probe"

    [call] = probe.gemini.calls()
    assert call.system == prompts.SUMMARY_RANGE
    assert call.response_schema is None
    report_input = prompts.report_input(["报税截止 10 月 15 日", "护照下周到期"])
    assert call.user == model_input.user_turn(report_input)

    assert get(probe, "/api/summary").json() == first
    assert len(probe.gemini.calls()) == 1


def test_a_report_without_usage_settles_the_full_reservation(probe):
    seed_summaries(probe, "Synthetic summary")
    probe.gemini.queue_generate(Reply(200, {"output": "Synthetic answer", "usage": {"available": False}}))
    now = int(time.time())
    result = probe.call("/reports/compute", kind="summary", now=now, budget_ms=30000)
    assert result["report"]["status"] == "ok"
    slot, reservation, settlement = result["budget"]
    assert slot == ["slot", now]
    assert reservation[0] == "reserve" and reservation[1] > 0
    assert settlement == ["settle", reservation[1], reservation[1], now]


def test_when_only_fresh_mail_fits_the_budget_the_report_still_includes_it(probe: Probe) -> None:
    request = {"kind": "recommendation", "top_n": 10, "now": NOW, "budget_ms": 30_000}
    probe.insert("summaries", event_id="new", created_at=NOW - HOUR, subject="s", summary="续签护照", model="m")
    estimate = probe.call("/reports/compute", tokens=False, **request)
    assert estimate["budget"][1][0] == "reserve"
    limit = estimate["budget"][1][1]

    probe.insert(
        "summaries", event_id="old", created_at=NOW - 3 * DAY, subject="s", summary="三天前仍待处理", model="m"
    )
    probe.gemini.queue_generate(text_reply(json.dumps(PICKS)))
    result = probe.call("/reports/compute", token_limit=limit, **request)
    both, fresh = [call[1] for call in result["budget"] if call[0] == "reserve"]
    assert both > fresh == limit
    body = result["report"]
    assert (body["new_count"], body["carryover_count"], body["task_count"]) == (1, 0, 1)
    [call] = probe.gemini.calls()
    assert "续签护照" in call.user and "三天前仍待处理" not in call.user


def test_the_newsletter_gets_the_counts_on_demand(probe):
    """reports.serve computes on demand at the real time: seed around it."""
    now = int(time.time())
    probe.insert("summaries", event_id="new", created_at=now - HOUR, subject="s", summary="新邮件", model="m")
    probe.insert(
        "summaries", event_id="old", created_at=now - 3 * DAY, subject="s", summary="三天前仍待处理", model="m"
    )
    response = probe.worker.hooks.get("/api/recommendation", params={"top": "10"}, auth=NEWSLETTER)
    body = assert_contract(response, "/api/recommendation")
    assert (body["new_count"], body["carryover_count"], body["task_count"]) == (1, 1, 2)
    # A report stored before the change (no counts) is still valid.
    old = {key: value for key, value in body.items() if key not in ("new_count", "carryover_count")}
    assert_contract(httpx.Response(200, json=old), "/api/recommendation")
    latest = probe.call("/reports/latest")["latest"]
    assert idl_errors("LatestReports", latest) == []


def owner_day(offset: int) -> str:
    """The owner's calendar day ``offset`` days from now."""
    return (datetime.now(ZoneInfo("America/Los_Angeles")) + timedelta(days=offset)).strftime("%Y-%m-%d")


def test_what_the_last_list_has_ahead_is_read_again_until_its_day(probe):
    now = int(time.time())
    mails = {
        # Asked for nothing and left the pending list by itself: the appointment stands.
        "dinner": ("示例餐厅晚餐已确认，无需操作。", now, ""),
        "pending": ("示例账单月底到期，请缴纳。", None, ""),
        # The owner dealt with these: dismissed, and made into a task.
        "dismissed": ("示例表格月底截止，请提交。", now, ""),
        "converted": ("示例诊所预约已确认，无需操作。", now, "task-1"),
        "over": ("示例展览已确认，无需操作。", now, ""),
        "undated": ("示例平台新令牌，无需操作。", now, ""),
    }
    for index, (event_id, (summary, triaged, task_id)) in enumerate(mails.items()):
        row = {"event_id": event_id, "created_at": now - 20 * DAY + index, "subject": "s", "summary": summary}
        probe.insert("summaries", **row, model="m", triaged_at=triaged, task_id=task_id)
    days = {"dinner": 2, "pending": 9, "dismissed": 9, "converted": 1, "over": -1}
    tasks = [
        {"rank": rank, "title": event_id, "reason": "示例", "kind": "event"}
        | ({"day": owner_day(days[event_id])} if event_id in days else {})
        | {"event_ids": [event_id], "age_days": 14}
        for rank, event_id in enumerate(mails, 1)
    ]
    last = {"tasks": tasks, "model": "m", "task_count": 6, "status": "ok", "top_n": 10}
    last |= {"computed_at": "2026-09-28T13:30:00Z", "window_start": "2026-09-27T13:30:00Z"}
    seed_report(probe, "recommendation", 10, last | {"window_end": "2026-09-28T13:30:00Z"}, age=26 * HOUR)
    probe.insert("summaries", event_id="other", created_at=now - 3 * DAY, subject="s", summary="待回复", model="m")
    mails["other"] = ("待回复", None, "")
    answer = pick(1, "示例餐厅晚餐", "（20 天前）预订已确认。") | {"kind": "event", "day": owner_day(2), "mails": [2]}
    today = time.strftime("%Y-%m-%d", time.gmtime(now))
    # A repeated attempt leaves out the rest of the pending mail. The list it stores is the last one of the next
    # computation, which goes on with what that list kept.
    for failures, read in ((1, {"dinner", "pending"}), (0, {"dinner", "other"})):
        probe.gemini.queue_generate(text_reply(json.dumps([answer], ensure_ascii=False)))
        job = {"kind": "recommendation", "top_n": 10, "now": now, "budget_ms": 60_000}
        done = probe.call("/reports/compute", **job, failures={f"recommendation/10/{today}": failures})["report"]
        assert (done["new_count"], done["carryover_count"]) == (0, 2)
        asked = probe.gemini.calls()[-1].user
        assert {event_id for event_id, (summary, *_) in mails.items() if summary in asked} == read
        # Older than the contract's longest age: still told apart from new mail.
        assert (done["tasks"][0]["event_ids"], done["tasks"][0]["age_days"]) == (["dinner"], 14)


def precompute_hours_ago(hours: int) -> str:
    """A REPORT_PRECOMPUTE_UTC whose latest occurrence was about ``hours`` ago."""
    return time.strftime("%H:%M", time.gmtime(time.time() - hours * HOUR))


def test_unusable_model_output_is_503_not_an_empty_list(probe):
    # An empty task list would read as "nothing important today" in the newsletter.
    seed_summaries(probe, "续签护照")
    probe.gemini.queue_generate(text_reply(json.dumps([pick(6, "续签护照", "第六项")])))
    response = get(probe, "/api/recommendation?top=5")
    assert (response.status_code, response.json()["error"]["code"]) == (503, "unavailable")
    assert_contract(response, "/api/recommendation")


def test_a_stored_unusable_report_is_recomputed(probe):
    seed_summaries(probe, "续签护照")
    invalid = {"tasks": [], "model": "m", "task_count": 1, "status": "model_output_invalid", "top_n": 10}
    invalid |= {"computed_at": "2026-09-28T13:30:00Z", "window_start": "2026-09-27T13:30:00Z"}
    seed_report(probe, "recommendation", 10, invalid | {"window_end": "2026-09-28T13:30:00Z"}, age=60)
    probe.gemini.queue_generate(text_reply(json.dumps(PICKS, ensure_ascii=False)))
    body = assert_contract(
        get(probe, "/api/recommendation?top=10", REPORT_PRECOMPUTE_UTC=precompute_hours_ago(2)), "/api/recommendation"
    )
    assert (body["status"], body["tasks"]) == ("ok", TASKS)


def test_row_from_since_the_latest_precompute_is_served_without_the_model(probe):
    seed_summaries(probe, "续签护照")
    seed_report(probe, "summary", 0, stored_summary("今天的日报"), age=HOUR)
    response = get(probe, "/api/summary", REPORT_PRECOMPUTE_UTC=precompute_hours_ago(2))
    assert response.json() == stored_summary("今天的日报")
    assert probe.gemini.calls() == []


def test_row_from_before_the_latest_precompute_is_recomputed(probe):
    # Yesterday's report, even under 24 hours old, must not be shown as today's.
    seed_summaries(probe, "续签护照")
    seed_report(probe, "summary", 0, stored_summary("昨天的日报"), age=3 * HOUR)
    probe.gemini.queue_generate(text_reply("今日重点：护照。"))
    body = assert_contract(get(probe, "/api/summary", REPORT_PRECOMPUTE_UTC=precompute_hours_ago(2)), "/api/summary")
    assert (body["status"], body["summary"]) == ("ok", "今日重点：护照。")
