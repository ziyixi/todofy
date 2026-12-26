"""Test Todofy with fakes and HTTP transports, never live accounts."""

import asyncio
import base64
import datetime
import json

import httpx
import pytest

import newsletter.contracts as contracts
import newsletter.personal as personal
import newsletter.todofy as todofy

TODAY = "2026-09-05"
INSTANT = datetime.datetime(2026, 9, 5, 18, 0, tzinfo=datetime.UTC)
USER, PASSWORD = "test-user", "test-secret-not-for-output"


def adapter(handler, **options):
    return todofy.Todofy(
        "https://todofy.example.org",
        USER,
        PASSWORD,
        transport=httpx.MockTransport(handler),
        clock=lambda: INSTANT,
        **options,
    )


def recommendation():
    return {
        "tasks": [
            {
                "rank": 1,
                "title": "确认会议安排",
                "reason": (
                    "邀请有两个候选时段。尚未确认你的时间，"
                    "请对照日历后回复。\n"
                    "不是已安排的会议。"
                ),
            },
            {
                "rank": 2,
                "title": "项目验收",
                "reason": "预览可以检查，但正式邮件还没有发送。",
            },
        ],
        "task_count": 7,
        "model": "MODEL_GEMINI_TEST_ONLY",
    }


MEETING = {
    "key": "todo.tasks.task-1",
    "title": "示例项目例会",
    "kind": "timed",
    "day": TODAY,
    "time": "15:00",
}


def context(*tasks):
    return {
        "version": 1,
        "as_of": "2026-09-05T18:00:00Z",
        "day": TODAY,
        "today": {"tasks": list(tasks)},
        "agreements": [],
        "unavailable": [],
    }


def answer(request, report, notes):
    """Answer the two reads; None stands for a source that is down."""
    value = notes if request.url.path.endswith("/context") else report
    return (
        httpx.Response(503)
        if value is None
        else httpx.Response(200, json=value)
    )


def valid(result):
    contracts.validate_personal_digest(todofy.printed(result))


@pytest.fixture(autouse=True)
def forbid_http_network(monkeypatch):
    async def forbidden(*args, **kwargs):
        pytest.fail("Todofy tests must not call real services")

    monkeypatch.setattr(
        httpx.AsyncHTTPTransport, "handle_async_request", forbidden
    )


async def test_reads_the_report_and_the_context_once_each():
    calls = []

    def handler(request):
        calls.append(request)
        assert request.method == "GET"
        expected_auth = base64.b64encode(f"{USER}:{PASSWORD}".encode()).decode()
        assert request.headers["Authorization"] == f"Basic {expected_auth}"
        assert request.headers["Accept"] == "application/json"
        return answer(request, recommendation(), context(MEETING))

    result = await adapter(handler).fetch(TODAY)
    assert sorted(str(request.url) for request in calls) == [
        "https://todofy.example.org/api/newsletter/context",
        "https://todofy.example.org/api/recommendation?top=10",
    ]
    assert result["state"] == "current"
    assert result["title"] == "今天"
    assert result["summary"] == ""
    assert result["items"] == [
        {
            "rank": 1,
            "title": "15:00｜示例项目例会",
            "detail": "任务清单",
        },
        {
            "rank": 2,
            "title": "要办｜确认会议安排",
            "detail": (
                "邀请有两个候选时段。尚未确认你的时间，请对照日历后回复。"
                " 不是已安排的会议。"
            ),
        },
        {
            "rank": 3,
            "title": "要办｜项目验收",
            "detail": "预览可以检查，但正式邮件还没有发送。",
        },
    ]
    assert result[todofy.REMINDER_KEYS] == ["todo.tasks.task-1"]
    assert result["fetched_at"] == INSTANT.isoformat()
    assert "不代表已经办完" in result["limitations"]
    assert not result["is_fixture"]
    assert PASSWORD not in json.dumps(result)
    valid(result)


async def test_either_source_may_be_missing_and_the_digest_says_so():
    without_tasks = await adapter(
        lambda request: answer(request, recommendation(), None)
    ).fetch(TODAY)
    assert without_tasks["summary"] == "今天没读到任务清单。"
    assert [entry["title"] for entry in without_tasks["items"]] == [
        "要办｜确认会议安排",
        "要办｜项目验收",
    ]
    without_mail = await adapter(
        lambda request: answer(request, None, context(MEETING))
    ).fetch(TODAY)
    assert without_mail["state"] == "current"
    assert without_mail["summary"] == "今天没读到邮件里的事项。"
    assert len(without_mail["items"]) == 1
    valid(without_tasks)
    valid(without_mail)


@pytest.mark.parametrize(
    ("missing", "warning"),
    [
        ("today", "今天没读到任务清单。"),
        ("agreements", "没读到不再提醒的约定"),
    ],
)
async def test_partial_context_names_an_unavailable_source(
    missing, warning, caplog
):
    partial = context() | {"unavailable": [missing]}
    result = await adapter(
        lambda request: answer(request, {"tasks": []}, partial)
    ).fetch(TODAY)
    assert warning in result["summary"]
    assert "reminder_context_unavailable" in caplog.text
    if missing == "today":
        assert "没有要提醒的事" not in result["summary"]
    valid(result)


@pytest.mark.parametrize("slow", ["context", "recommendation"])
async def test_stalled_source_keeps_the_other_within_context_budget(
    monkeypatch, slow
):
    calls = []
    monkeypatch.setattr(todofy, "_CONTEXT_SECONDS", 0.02)

    async def handler(request):
        calls.append(request.url.path)
        if request.url.path.endswith("/" + slow):
            await asyncio.Event().wait()
        return answer(request, recommendation(), context(MEETING))

    async with asyncio.timeout(2):
        result = await adapter(handler).fetch(TODAY)
    valid(result)
    assert len(calls) == 2
    assert result["state"] == "current"
    if slow == "recommendation":
        assert result["summary"] == "今天没读到邮件里的事项。"
        assert len(result["items"]) == 1
    else:
        assert "今天没读到任务清单。" in result["summary"]
        assert len(result["items"]) == 2


def test_reader_errors_use_the_tasks_name():
    for code in todofy._MESSAGES:
        message = todofy.unavailable_digest(code)
        assert "Tasks" in message["summary"]
        assert "Todofy" not in message["source_label"]


async def test_missing_report_and_task_list_are_unavailable_together():
    partial = context() | {"unavailable": ["today"]}
    result = await adapter(
        lambda request: answer(request, None, partial)
    ).fetch(TODAY)
    assert result["state"] == "unavailable"
    valid(result)


async def test_what_is_missing_leads_even_when_nothing_else_was_read():
    missing = [{"text": "示例没有更新", "day": TODAY, "time": "09:05"}]
    partial = context() | {"unavailable": ["today"], "missing": missing}
    result = await adapter(
        lambda request: answer(request, None, partial)
    ).fetch(TODAY)
    assert result["state"] == "current"
    assert result["items"] == [
        {
            "rank": 1,
            "title": "现在就少｜示例没有更新",
            "detail": "从 9/5 09:05 起",
        }
    ]
    assert "今天没读到邮件里的事项。" in result["summary"]
    valid(result)


async def test_the_fullest_day_still_fits_the_edition():
    soon = [
        MEETING | {"key": f"todo.tasks.d{day}", "day": f"2026-09-{day:02}"}
        for day in range(6, 13)
    ]
    today = [
        MEETING | {"key": f"todo.tasks.t{n}", "title": f"示例 {n}"}
        for n in range(12)
    ]
    account = recommendation()["tasks"][0] | {
        "kind": "account",
        "label": "示例平台 新令牌",
        "age_days": 0,
    }
    missing = [{"text": "示例没有更新", "day": TODAY, "time": "09:05"}] * 6
    full = context(*today, *soon) | {"missing": missing}
    result = await adapter(
        lambda request: answer(request, {"tasks": [account]}, full), top=10
    ).fetch(TODAY)
    assert len(result["items"]) == 21
    valid(result)


async def test_a_context_that_does_not_fit_is_left_out(caplog):
    for value in (
        context(MEETING) | {"day": "2026-09-04"},
        context(MEETING) | {"version": 2},
        {"day": TODAY},
        [],
    ):
        result = await adapter(
            lambda request, value=value: answer(
                request, recommendation(), value
            )
        ).fetch(TODAY)
        assert result["summary"] == "今天没读到任务清单。"
        assert len(result["items"]) == 2
    assert MEETING["title"] not in caplog.text


async def test_nothing_to_say_is_not_a_failure():
    result = await adapter(
        lambda request: answer(request, {"tasks": []}, context())
    ).fetch(TODAY)
    assert result["state"] == "empty"
    assert result["summary"] == "没有要提醒的事。"
    assert result["items"] == []
    valid(result)


async def test_summary_is_opt_in_and_only_one_call():
    calls = []
    narrative = (
        "事项一有待回复，当前信息尚不足以确认截止时间。\n"
        "\n"
        "事项二只是通知，无需行动。"
    )

    def handler(request):
        calls.append(request)
        assert str(request.url) == "https://todofy.example.org/api/summary"
        return httpx.Response(
            200,
            json={
                "summary": narrative,
                "task_count": 4,
                "time_window_hours": 24,
            },
        )

    result = await adapter(handler, mode="summary").fetch(TODAY)
    assert len(calls) == 1
    assert result["summary"] == narrative
    assert result["items"] == []  # Never invent structured events from prose.
    assert result["task_count"] == 4
    assert "综合概述" in result["source_label"]


async def test_empty_summary_is_success_not_upstream_obsolete_alarm():
    result = await adapter(
        lambda _: httpx.Response(
            200,
            json={
                "summary": (
                    "Please check your service as it's highly not possible..."
                ),
                "task_count": 0,
                "time_window_hours": 24,
            },
        ),
        mode="summary",
    ).fetch(TODAY)
    assert result["state"] == "empty"
    assert result["task_count"] == 0
    assert "check your service" not in result["summary"]
    assert "不代表没有未完成任务" in result["summary"]


@pytest.mark.parametrize(
    "status,code",
    [
        (401, "todofy_auth_failed"),
        (403, "todofy_auth_failed"),
        (429, "todofy_unavailable"),
        (500, "todofy_unavailable"),
        (302, "todofy_unavailable"),
    ],
)
async def test_failures_have_one_attempt_no_body_leak_or_redirect(status, code):
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(
            status,
            content=f"private event {PASSWORD}",
            headers={"Location": "https://attacker.example.org/leak"},
        )

    result = await adapter(handler).fetch(TODAY)
    assert len(calls) == 2  # One per route.
    assert result["state"] == "unavailable"
    assert result["error_code"] == code
    assert "task_count" not in result
    assert PASSWORD not in str(result)


@pytest.mark.parametrize(
    "payload",
    [
        None,
        [],
        {},
        {"tasks": "bad"},
        {"tasks": [{}]},
        {"tasks": [], "task_count": True},
        {"tasks": [], "task_count": -1},
        {"tasks": [{"title": "Title only", "reason": ""}]},
        {"tasks": [{"rank": True, "title": "title", "reason": "detail"}]},
        {"tasks": [{"title": "t", "reason": "d"}] * 11},
    ],
)
async def test_invalid_recommendations_not_silently_treated_as_empty(payload):
    result = await adapter(lambda _: httpx.Response(200, json=payload)).fetch(
        TODAY
    )
    assert result["state"] == "unavailable"
    assert result["error_code"] == "todofy_invalid_response"


@pytest.mark.parametrize(
    "payload",
    [
        {"summary": "x", "task_count": True, "time_window_hours": 24},
        {"summary": "", "task_count": 1, "time_window_hours": 24},
        {"summary": "x", "task_count": 1},
        {"summary": "x", "task_count": 1, "time_window_hours": 48},
        {"summary": "x\u0000", "task_count": 1, "time_window_hours": 24},
        {"summary": "x" * 20_001, "task_count": 1, "time_window_hours": 24},
    ],
)
async def test_invalid_summary_not_published(payload):
    result = await adapter(
        lambda _: httpx.Response(200, json=payload), mode="summary"
    ).fetch(TODAY)
    assert result["state"] == "unavailable"
    assert result["error_code"] == "todofy_invalid_response"


@pytest.mark.parametrize(
    "content",
    [
        b"not json",
        b'{"tasks": [], "tasks": []}',
        b'{"tasks": [], "other": NaN}',
        b'{"tasks":' + b" " * (128 * 1024) + b"[]}",
        b"\xff",
    ],
)
async def test_bad_or_oversize_json(content):
    result = await adapter(
        lambda _: httpx.Response(
            200, content=content, headers={"Content-Type": "application/json"}
        )
    ).fetch(TODAY)
    assert result["error_code"] == "todofy_invalid_response"


async def test_html_response_is_not_parsed_as_json():
    result = await adapter(
        lambda _: httpx.Response(
            200, content='{"tasks":[]}', headers={"Content-Type": "text/html"}
        )
    ).fetch(TODAY)
    assert result["error_code"] == "todofy_invalid_response"


@pytest.mark.parametrize(
    "error,code",
    [
        (httpx.ReadTimeout, "todofy_timeout"),
        (httpx.ConnectError, "todofy_unavailable"),
    ],
)
async def test_transport_errors_are_safe(error, code):
    def handler(request):
        raise error(PASSWORD, request=request)

    result = await adapter(handler).fetch(TODAY)
    assert result["error_code"] == code
    assert PASSWORD not in str(result)


async def test_wall_timeout_bounds_slow_stream_and_does_not_retry():
    calls = []

    async def handler(request):
        calls.append(request)
        await asyncio.sleep(1)
        return httpx.Response(200, json=recommendation())

    result = await adapter(handler, timeout=0.005).fetch(TODAY)
    assert result["error_code"] == "todofy_timeout"
    assert len(calls) == 2  # One per route.


async def test_cancellation_propagates():
    async def handler(request):
        raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        await adapter(handler).fetch(TODAY)


@pytest.mark.parametrize("issue_date", ["2026-09-04", "2026-09-06"])
async def test_current_rolling_window_cannot_masquerade_as_historical_or_future(
    issue_date,
):
    def forbidden(request):
        pytest.fail("Historical dates must never fetch current private events")

    result = await adapter(forbidden).fetch(issue_date)
    assert result["error_code"] == "todofy_historical_unavailable"


async def test_issue_date_uses_configured_timezone():
    seen = []
    backend = todofy.Todofy(
        "https://todofy.example.org",
        USER,
        PASSWORD,
        transport=httpx.MockTransport(
            lambda request: (
                seen.append(request) or httpx.Response(200, json={"tasks": []})
            )
        ),
        clock=lambda: datetime.datetime(2026, 9, 6, 1, 0, tzinfo=datetime.UTC),
    )
    assert (await backend.fetch(TODAY))["state"] == "empty"
    assert len(seen) == 2


@pytest.mark.parametrize(
    "url",
    [
        "http://todofy.example.org",
        "https://user:password@todofy.example.org",
        "https://todofy.example.org/private",
        "https://todofy.example.org?key=secret",
        "https://todofy.example.org#fragment",
        "https://todofy.example.org:444",
        "https://todofy.example.org\n",
        "https://todofy.example.org\\@evil.example.org",
        "https://todofy.example.org%2fattacker.example.org",
        "not a URL",
    ],
)
def test_reject_unsafe_service_url_without_echoing_input(url):
    with pytest.raises(
        ValueError, match="Invalid Todofy HTTPS origin or credentials"
    ) as caught:
        todofy.Todofy(url, USER, PASSWORD)
    assert url not in str(caught.value)
    assert PASSWORD not in str(caught.value)


@pytest.mark.parametrize(
    "username,password",
    [
        ("", "password"),
        ("user", ""),
        ("user:other", "password"),
        ("user", "password\r\n"),
        ("user\x00", "password"),
    ],
)
def test_reject_invalid_auth_without_echo(username, password):
    with pytest.raises(ValueError, match="Invalid Todofy"):
        todofy.validate_todofy_configuration(
            "https://todofy.example.org", username, password
        )


@pytest.mark.parametrize(
    "options",
    [
        {"mode": "both"},
        {"top": 0},
        {"top": 11},
        {"top": True},
        {"timeout": float("nan")},
        {"timeout": 0},
    ],
)
def test_invalid_bounds(options):
    with pytest.raises(ValueError, match="Invalid Todofy"):
        todofy.Todofy("https://todofy.example.org", USER, PASSWORD, **options)


async def test_fakes_and_disabled_are_offline_and_honest():
    disabled = await todofy.DisabledTodofy().fetch(TODAY)
    assert disabled["state"] == "disabled"
    assert "task_count" not in disabled
    first = await todofy.FakeTodofy().fetch(TODAY)
    assert first == await todofy.FakeTodofy().fetch(TODAY)
    assert first["is_fixture"]
    assert [entry["title"] for entry in first["items"]] == [
        "12:30｜示例餐厅午餐",
        "今天｜回复研究讨论的时间",
        "账号｜●示例平台 新令牌",
        "9/8 周二｜15:00 示例书店取书",
    ]
    assert "未连接" in first["limitations"]
    valid(first)
    contracts.validate_personal_digest(disabled)


@pytest.mark.parametrize(
    "value", ["2026-02-30", "20260905", "2026-9-5", "not-a-date"]
)
async def test_invalid_issue_dates(value):
    with pytest.raises(ValueError, match="Invalid Todofy issue date"):
        await todofy.DisabledTodofy().fetch(value)


def test_unknown_exception_text_cannot_become_visible_error_code():
    result = todofy.unavailable_digest(PASSWORD)
    assert result["error_code"] == "todofy_unavailable"
    assert PASSWORD not in str(result)


async def test_top_limits_what_is_shown_not_what_is_asked_for():
    payload = {
        "tasks": [
            {
                "rank": 1,
                "title": "信用卡账单已出",
                "reason": "电子账单可查看。",
            },
            {"rank": 4, "title": "确认会议安排", "reason": "请回复候选时段。"},
            {
                "rank": 2,
                "title": "AutoPay failed",
                "reason": "Payment was declined; bank review needed.",
            },
            {"rank": 5, "title": "待取件", "reason": "请领取包裹。"},
        ],
        "task_count": 23,
    }

    result = await adapter(
        lambda request: answer(request, payload, context()), top=2
    ).fetch(TODAY)
    # The report's own ranks decide; the routine statement takes no place.
    assert [entry["title"] for entry in result["items"]] == [
        "要办｜AutoPay failed",
        "要办｜确认会议安排",
    ]
    assert result["summary"] == "另有 1 条没列出，见任务和邮件。"
    valid(result)


@pytest.mark.parametrize(
    "title,detail",
    [
        ("Statement available", "Your monthly statement is ready."),
        ("信用卡账单已出", "本期电子账单可查看。"),
        ("银行对账单已生成", "可下载本期对账单。"),
        ("Statement is now available", "Please pay your bill."),
        ("信用卡账单已出", "请还款。"),
        (
            "Credit card payment reminder",
            "Autopay is enabled. Payment due September 20.",
        ),
        ("信用卡账单还款提醒", "已开通自动还款，将在到期日处理。"),
        ("Monthly bill", "Automatic payment has been scheduled."),
    ],
)
def test_routine_notices_take_no_place(title, detail):
    assert personal.is_routine(f"{title}\n{detail}")


@pytest.mark.parametrize(
    "detail",
    [
        "Autopay is enabled, but the latest payment failed.",
        "Autopay is active; this account is past due.",
        "Automatic payment scheduled, but insufficient funds were reported.",
        "Autopay is enabled; only a partial payment was received.",
        "Autopay is enabled; payment was not successful.",
        "Autopay is enabled; the amount increased unexpectedly.",
        "Autopay is active, but a suspicious charge requires review.",
        "Autopay is enabled; SECURITY ALERT: unrecognized login.",
        "Autopay is enabled; this payment was returned by the bank.",
        "Autopay is enabled; the card has expired.",
        "已开通自动还款，但本次扣款失败。",
        "已设置自动扣款，银行提示余额不足。",
        "已启用自动还款，但本期账单已逾期。",
        "已安排自动扣款，本期只完成部分还款。",
        "已开通自动还款，但发现不明交易和盗刷风险。",
        "已启用自动扣款，但本次未成功。",
        "已设置自动付款，费用上涨且金额变更。",
        "已开通自动还款，本次扣款未到账。",
        "已开通自动还款，但卡片过期需要处理。",
    ],
)
def test_autopay_and_statement_terms_never_suppress_an_exception(detail):
    assert not personal.is_routine(
        f"Credit card statement available / 信用卡账单已出\n{detail}"
    )


@pytest.mark.parametrize(
    "title,detail",
    [
        (
            "Statement available",
            "Payment is due September 20; autopay status unknown.",
        ),
        ("Statement available", "Autopay is not enabled. Please pay manually."),
        ("Monthly bill", "Autopay disabled; payment required."),
        ("Statement ready", "Never set up autopay; minimum payment required."),
        ("信用卡账单已出", "自动还款状态未知，需要核对。"),
        ("信用卡账单已生成", "尚未开通自动还款，需自行还款。"),
        ("信用卡账单已出", "自动扣款是否安排尚未核实。"),
        ("信用卡账单已出", "本期应还金额有明确付款截止日。"),
        (
            "Statement available",
            "Tax document: retain for the filing deadline.",
        ),
        ("Statement available", "A medical billing dispute requires review."),
        (
            "Statement available",
            "Autopay is enabled, but something looks wrong.",
        ),
        ("信用卡账单已出", "已开通自动还款，不过这次出现了新的问题。"),
        (
            "Credit card statements available",
            "Autopay is enabled for Card A. Card B payment due tomorrow.",
        ),
        ("信用卡账单已出", "已开通自动还款；另一张卡本期也有还款要求。"),
        ("会议信息", "请回复两个候选时段。"),
        ("Payment settings", "Autopay information without a status."),
        (
            "Statement available",
            "Autopay is enabled. No overdue balance was reported.",
        ),
    ],
)
def test_unknown_manual_deadline_or_nonroutine_document_is_retained(
    title, detail
):
    assert not personal.is_routine(f"{title}\n{detail}")
