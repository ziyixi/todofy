"""Rules for the reminders of the day, on invented items only."""

import datetime

import pytest

import newsletter.reminders as reminders
import newsletter.rendering as rendering

TODAY = datetime.date(2031, 3, 12)  # A Wednesday.


def mail(title, kind="todo", days=None, time="", age=0, **fields):
    """An item of a Todofy recommendation, dated `days` from today."""
    task = {
        "rank": 1,
        "title": title,
        "reason": f"{title}的说明。",
        "kind": kind,
        "age_days": age,
        "event_ids": [title.encode().hex()[:90]],
    } | fields
    if days is not None:
        day = TODAY + datetime.timedelta(days=days)
        task |= {"day": day.isoformat(), "start_time": time}
    return task


def task(title, days=0, time="", key="todo.tasks.t1", kind="deadline"):
    """A dated task of the assistant's context."""
    day = TODAY + datetime.timedelta(days=days)
    return {
        "key": key,
        "title": title,
        "kind": "timed" if time else kind,
        "day": day.isoformat(),
        "time": time,
    }


def context(*tasks, agreements=(), day=TODAY):
    return {
        "version": 1,
        "day": day.isoformat(),
        "today": {"tasks": list(tasks)},
        "agreements": list(agreements),
    }


def chosen(mails=(), tasks=(), agreements=(), maximum=5, missing=()):
    answer = context(*tasks, agreements=agreements) | {"missing": list(missing)}
    read = reminders.from_context(answer, TODAY)
    return reminders.select(
        [*read.tasks, *reminders.from_report(list(mails))],
        read.mutes,
        TODAY,
        maximum,
        read.missing,
    )


def titles(*args, **kwargs):
    return [item["title"] for item in chosen(*args, **kwargs).items]


def test_an_appointment_waits_for_its_own_day():
    assert titles([mail("示例餐厅午餐", "event", 0, "12:30", age=5)]) == [
        "12:30｜示例餐厅午餐"
    ]
    # Two days ahead it is only named among the coming days.
    assert titles([mail("示例餐厅午餐", "event", 2, "12:30")]) == [
        "3/14 周五｜12:30 示例餐厅午餐"
    ]
    assert titles([mail("示例餐厅午餐", "event", -1, "12:30")]) == []
    assert titles([mail("示例展览", "event", 15)]) == []


def test_a_deadline_shows_the_day_before_and_on_the_day():
    assert titles([mail("提交示例表格", days=0, age=9)]) == [
        "今天｜提交示例表格"
    ]
    assert titles([mail("提交示例表格", days=1, time="09:00", age=9)]) == [
        "明天 09:00｜提交示例表格"
    ]
    assert titles([mail("提交示例表格", days=7)]) == ["3/19 周三｜提交示例表格"]


def test_an_old_bill_is_not_repeated_until_the_day_before():
    bill = "付示例账单"
    assert titles([mail(bill, days=5, age=1)]) == [f"3/17 周一｜{bill}"]
    assert titles([mail(bill, days=5, age=2)]) == []
    assert titles([mail(bill, days=1, age=6)]) == [f"明天｜{bill}"]
    # An appointment stands however long ago it was booked.
    assert titles([mail("示例餐厅午餐", "event", 5, age=14)]) == [
        "3/17 周一｜示例餐厅午餐"
    ]


def test_an_empty_week_names_what_comes_next():
    mails = [
        mail("付示例账单", days=9),
        mail("示例展览", "event", 12),
        mail("示例聚会", "event", 15),
    ]
    tasks = [
        task("交示例表格", days=9),
        task("交示例表格", days=9, key="todo.tasks.t2"),
        task("续示例证件", days=14, key="todo.tasks.t3"),
    ]
    assert titles(mails) == ["3/24 周一｜示例展览"]
    assert titles(mails, tasks) == ["3/21 周五｜交示例表格"] * 2
    # One thing in the coming week is enough.
    assert titles([*mails, mail("示例午餐", "event", 7)], tasks) == [
        "3/19 周三｜示例午餐"
    ]


def test_what_is_over_or_old_goes_away():
    # The owner's own example: a bill without a date, six days old.
    assert titles([mail("缴示例水费", age=6)]) == []
    assert titles([mail("缴示例水费", age=1)]) == ["要办｜缴示例水费"]
    # Past due counts only while its mail is new.
    assert titles([mail("补缴示例账单", days=-2, age=0)]) == [
        "要办｜补缴示例账单"
    ]
    assert titles([mail("补缴示例账单", days=-2, age=1)]) == []


def test_account_notices_share_one_line_on_the_day_they_arrive():
    selection = chosen(
        [
            mail("示例平台新建了令牌", "account", label="示例平台 新令牌"),
            mail("示例网盘有新登录", "account", label="示例网盘 新登录"),
            mail("示例网盘又有新登录", "account", label="示例网盘 新登录"),
            mail("旧的账号通知", "account", age=1, label="旧通知"),
        ]
    )
    assert selection.items == [
        {
            "rank": 1,
            "title": "账号｜●示例平台 新令牌　●示例网盘 新登录",
            "detail": "不是你自己做的才要处理",
        }
    ]
    assert len(selection.keys) == 3
    many = chosen(
        [mail(f"通知{n}", "account", label=f"服务{n}") for n in range(8)]
    )
    assert many.items[0]["detail"].endswith("另有 2 条没列出")


def test_order_is_the_order_of_the_day():
    assert titles(
        [
            mail("没写日期的事"),
            mail("明天截止的事", days=1),
            mail("今天截止的事", days=0),
            mail("示例平台新令牌", "account", label="示例平台"),
            mail("周末的聚会", "event", 3),
        ],
        [
            task("下午的会", time="15:00", key="todo.tasks.b"),
            task("上午的会", time="09:30", key="todo.tasks.a"),
        ],
        maximum=6,
    ) == [
        "09:30｜上午的会",
        "15:00｜下午的会",
        "今天｜今天截止的事",
        "要办｜没写日期的事",
        "明天｜明天截止的事",
        "账号｜●示例平台",
        "3/15 周六｜周末的聚会",
    ]


def test_tasks_only_planned_for_today_stay_few():
    planned = [
        task(f"排在今天的事{n}", key=f"todo.tasks.p{n}", kind="planned")
        for n in range(5)
    ]
    selection = chosen(
        [mail("没写日期的事")],
        [task("今天截止的事"), *planned],
        maximum=6,
    )
    assert [item["title"] for item in selection.items] == [
        "今天｜今天截止的事",
        "今天｜排在今天的事0",
        "今天｜排在今天的事1",
        "今天｜排在今天的事2",
        "要办｜没写日期的事",
    ]
    assert selection.omitted == 2
    assert [item["detail"] for item in selection.items[:2]] == [
        "任务清单，当天截止",
        "任务清单",
    ]
    assert "todo.tasks.p3" not in selection.keys


def test_a_mail_and_the_task_made_from_it_are_one_reminder():
    by_name = chosen(
        [mail("回复 示例同事", days=0, event_ids=["m1"])],
        [task("回复示例同事")],
    )
    assert [item["title"] for item in by_name.items] == ["今天｜回复示例同事"]
    assert by_name.items[0]["detail"] == "回复 示例同事的说明。"
    assert by_name.keys == ["todo.tasks.t1", "todo.todofy.m1"]
    by_time = chosen(
        [mail("示例诊所预约", "event", 0, "10:00", event_ids=["m1"])],
        [task("看牙", time="10:00")],
    )
    assert [item["title"] for item in by_time.items] == ["10:00｜看牙"]
    assert "示例诊所预约" in by_time.items[0]["detail"]
    assert by_time.keys == ["todo.tasks.t1", "event.todofy.m1"]
    # Two of the owner's own tasks at one time stay two.
    assert (
        len(
            titles(
                tasks=[
                    task("看牙", time="10:00", key="todo.tasks.a"),
                    task("例会", time="10:00", key="todo.tasks.b"),
                ]
            )
        )
        == 2
    )


def test_what_the_owner_settled_is_left_out_by_key():
    agreements = [
        {"key": "x", "text": "忽略", "mutes": ["account.todofy."]},
        {"key": "y", "text": "没有前缀", "mutes": []},
        {"key": "z", "text": "坏的", "mutes": "todo"},
        {"key": "w", "text": "太短", "mutes": ["", "t"]},
    ]
    assert titles(
        [
            mail("示例平台新令牌", "account", event_ids=["m1"]),
            mail("要办的事", event_ids=["m2"]),
        ],
        agreements=agreements,
    ) == ["要办｜要办的事"]


def test_a_full_day_counts_what_it_leaves_out():
    selection = chosen([mail(f"事项{n}") for n in range(7)])
    assert len(selection.items) == 5
    assert selection.omitted == 2


def test_an_old_report_without_kinds_still_ages():
    report = [
        {"rank": 1, "title": "缴示例水费", "reason": "（6 天前）账单已出。"},
        {"rank": 2, "title": "回复示例邀请", "reason": "（1 天前）对方在等。"},
        {"rank": 3, "title": "信用卡账单已出", "reason": "可查看账单。"},
    ]
    assert chosen(report).items == [
        {"rank": 1, "title": "要办｜回复示例邀请", "detail": "对方在等。"}
    ]


def test_long_or_odd_text_stays_one_short_line():
    [item] = chosen(
        [
            mail(
                "标题｜里有\n分隔",
                reason="第一句。" + "很长的说明" * 40 + "。",
                event_ids=["../bad", 3, "good-1"],
                day="2031-02-30",
                start_time="25:00",
            )
        ]
    ).items
    assert item["title"] == "要办｜标题|里有 分隔"
    assert item["detail"] == "第一句。"


@pytest.mark.parametrize(
    "value",
    [
        None,
        {},
        context(day=TODAY - datetime.timedelta(days=1)),
        context() | {"version": 2},
        context() | {"today": []},
        context() | {"agreements": None},
    ],
)
def test_an_unusable_context_is_refused_whole(value):
    with pytest.raises(ValueError, match=r"[Cc]ontext"):
        reminders.from_context(value, TODAY)


def test_unusable_entries_are_skipped():
    read = reminders.from_context(
        context(
            "text",
            task("", key="todo.tasks.a"),
            task("没有键") | {"key": "tasks"},
            task("没有日期") | {"day": "soon"},
            task("可以用"),
        ),
        TODAY,
    )
    assert [entry.title for entry in read.tasks] == ["可以用"]


def test_what_is_missing_comes_first_and_takes_no_place():
    selection = chosen(
        [mail("示例平台新令牌", "account", label="示例平台 新令牌")],
        [task("交示例表格"), task("示例例会", time="09:30")],
        maximum=1,
        missing=[
            {"text": "邮件没有归档", "day": "2031-03-11", "time": "22:05"},
            {"text": "今天的示例没有更新", "day": "2031-03-12", "time": ""},
        ],
    )
    assert [(item["rank"], item["title"]) for item in selection.items] == [
        (1, "现在就少｜邮件没有归档"),
        (2, "现在就少｜今天的示例没有更新"),
        (3, "09:30｜示例例会"),
        (4, "账号｜●示例平台 新令牌"),
    ]
    assert [item["detail"] for item in selection.items[:2]] == [
        "从 3/11 22:05 起",
        "从 3/12 起",
    ]
    assert selection.omitted == 1


def test_missing_entries_are_bounded_and_unusable_ones_skipped():
    good = {"text": "示例", "day": "2031-03-11", "time": "25:00"}
    entries = ["text", {}, good | {"text": " "}, good | {"day": "x"}]
    read = reminders.from_context(
        context() | {"missing": entries + [good] * 9}, TODAY
    )
    assert read.missing == (
        reminders.Missing("示例", datetime.date(2031, 3, 11)),
    ) * (reminders.MAX_MISSING)
    # An assistant of an older release says nothing about it.
    for value in (context(), context() | {"missing": None}):
        assert reminders.from_context(value, TODAY).missing == ()


def test_the_mail_puts_dated_rows_on_their_own_list():
    selection = chosen(
        [
            mail("示例餐厅午餐", "event", 0, "12:30"),
            mail("示例书店取书", "event", 3, "15:00"),
            mail("示例平台新令牌", "account", label="示例平台 新令牌"),
        ]
    )
    rows = rendering.personal_rows(selection.items)
    assert [row["lead"] for row in rows["rows"]] == ["12:30", "账号"]
    assert rows["rows"][1]["chips"] == [
        {"text": "示例平台 新令牌", "open": False}
    ]
    assert [(row["lead"], row["title"]) for row in rows["coming"]] == [
        ("3/15 周六", "15:00 示例书店取书")
    ]
