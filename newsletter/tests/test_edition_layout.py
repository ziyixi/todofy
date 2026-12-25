"""Test the production mail layout: many short stories with small charts."""

import pathlib

import pytest

import newsletter.contracts as contracts
import tests.support.rendering as rendering

ISSUE_DATE = "2026-12-20"
# Gmail cuts a longer message and hides the rest behind a link.
GMAIL_CLIP_BYTES = 102 * 1024
TEXT = (
    "虚构城市昨天启用了第一条夜间电车，每晚多开十二班。原来末班车十点半就停，"
    "下夜班的人只能打车；今年拿到补贴，才补上司机工资。先试跑半年，"
    "三月公布客流，再决定要不要延长到郊区。"
)


@pytest.fixture(scope="module")
def source():
    root = pathlib.Path(__file__).resolve().parents[1]
    return (root / "content-config/templates/edition.html.j2").read_text(
        encoding="utf-8"
    )


def packet(number):
    content = {
        "title": f"虚构资料 {number}",
        "body": "只供测试。",
        "tags": [],
        "sources": [
            {
                "id": f"s{index}",
                "title": f"虚构来源 {number}-{index}",
                "url": f"https://www.site{index}.example.org/news/{number}",
                "excerpt": "",
                "access_scope": "full_text",
                "published_at": "",
            }
            for index in range(3)
        ],
    }
    return {
        "id": f"p{number}",
        "workflow_id": "fixture",
        "producer_id": "fixture",
        "content_hash": contracts.content_hash(content),
        "created_at": "2026-12-20T00:00:00Z",
        "is_fixture": True,
        "content": content,
    }


def draft(kinds):
    return {
        "title": "每日简报",
        "subject": "每日简报 · 2026-12-20",
        "introduction": "",
        "limitations": "",
        "sections": [
            {
                "kind": kind,
                "heading": f"虚构第 {number} 条：夜间电车开始运行",
                "paragraphs": [
                    {
                        "text": TEXT,
                        "citations": [f"p{number}/s{i}" for i in range(3)],
                    }
                ],
                "limitations": "",
            }
            for number, kind in enumerate(kinds)
        ],
    }


def chart(number, kind, *points, unit="%"):
    return {
        "section": number,
        "chart": {
            "kind": kind,
            "question": f"虚构图题 {number}",
            "metric": "虚构指标",
            "unit": unit,
            "period": "2026 年",
            "caption": f"虚构图注 {number}。",
            "alt_text": f"虚构图的说明 {number}",
            "limitations": "",
            "points": [
                {
                    "label": label,
                    **({"decimal_value": value} if value else {}),
                    "citations": [f"p{number}/s0"],
                }
                for label, value in points
            ],
        },
    }


KINDS = ["world", "ai_ml", "ai_ml", "ai_ml", "technology", "technology"]
KINDS += ["economy", "economy", "health", "health", "science"]
CHARTS = [
    chart(
        0,
        "steps",
        ("出口商：申请 → 新：先交议会 → 发证", ""),
        ("其他人：申请 → 新：一律拒发", ""),
        unit="步",
    ),
    chart(1, "share", ("甲", "48"), ("乙", "33"), ("丙", "19"), unit="兆瓦"),
    chart(4, "line", ("八月", "21"), ("九月", "18"), ("十月", "9")),
    chart(6, "bar", ("合用", "20.4"), ("单用", "11"), ("安慰剂", "-2.8")),
]
DIGEST = {
    "state": "current",
    "title": "今天与你有关",
    "summary": "",
    "items": [
        {"rank": 1, "title": "12:30｜虚构餐厅午餐", "detail": "虚构路 1 号"},
        {"rank": 2, "title": "授权｜●甲银行　●丁网站", "detail": "凌晨两点"},
        {"rank": 3, "title": "12/23 周三｜15:00 虚构取书", "detail": "预约"},
    ],
    "time_window_hours": 24,
    "fetched_at": "2026-12-20T13:00:00+00:00",
    "source_label": "虚构",
    "limitations": "",
    "is_fixture": True,
    "error_code": "",
}


@pytest.fixture(scope="module")
def rendered(source):
    return rendering.render_edition(
        draft(KINDS),
        [packet(number) for number in range(len(KINDS))],
        ISSUE_DATE,
        is_fixture=True,
        personal_digest=DIGEST,
        template_source=source,
        figures=CHARTS,
    )


def body_text(html):
    """What a reader sees, without the hidden inbox preview line."""
    return "".join(rendering.ParsedEmail(html.split("</div>", 1)[1]).text)


def test_a_full_issue_is_never_clipped_and_needs_no_image(rendered):
    parsed = rendering.ParsedEmail(rendered["html"])
    assert len(rendered["html"].encode()) < GMAIL_CLIP_BYTES
    assert rendered["chart_png"] == ""
    assert not {"img", "svg", "script"}.intersection(parsed.tags)


def test_each_story_carries_its_own_chart_and_sources(rendered):
    visible = body_text(rendered["html"])
    headings = [visible.index(f"虚构第 {n} 条") for n in range(len(KINDS))]
    assert headings == sorted(headings)
    for item in CHARTS:
        number = item["section"]
        story = visible[headings[number] : headings[number + 1]]
        for name in ("question", "caption"):
            assert item["chart"][name] in story
        assert f'aria-label="{item["chart"]["alt_text"]}"' in rendered["html"]
        assert "site0.example.org" in story
    assert visible.count("虚构图题") == len(CHARTS)


def test_the_personal_block_opens_the_mail_and_subjects_are_named_once(
    rendered,
):
    visible = body_text(rendered["html"])
    order = ["今天与你有关", "12:30", "甲银行", "丁网站"]
    order += ["接下来几天", "12/23 周三", "15:00 虚构取书"]
    order += ["头条", "虚构第 0 条", "虚构第 1 条", "经济与产业", "科学"]
    places = [visible.index(text) for text in order]
    assert places == sorted(places)
    for group in ("头条", "经济与产业", "健康", "科学"):
        assert visible.count(group) == 1
    assert "是什么" not in visible and "为什么" not in visible


def test_a_long_name_breaks_inside_its_mark_on_a_phone(source):
    # As long as a notice without a short name of its own can make it.
    name = "虚构平台有一次新的登录，请核对是不是你本人操作的"
    html = rendering.render_edition(
        draft(["world"]),
        [packet(0)],
        ISSUE_DATE,
        personal_digest={
            **DIGEST,
            "items": [{"rank": 1, "title": f"账号｜●{name}", "detail": "合成"}],
        },
        template_source=source,
    )["html"]
    opening = html[: html.index(name)].rpartition("<span ")[2]
    assert "display:inline-block" in opening
    assert "overflow-wrap:anywhere" in opening and "nowrap" not in opening


def test_an_ordinary_issue_leaves_no_empty_block(source):
    packets = [{**packet(0), "is_fixture": False}]
    html = rendering.render_edition(
        draft(["world"]), packets, ISSUE_DATE, template_source=source
    )["html"]
    visible = body_text(html)
    assert "1 条" in visible and "None" not in html
    assert "模拟材料" not in visible and "延伸阅读" not in visible
    assert 'role="img"' not in html and 'bgcolor="#f2f5ee"' not in html


def test_the_mail_stays_light_in_every_client(rendered):
    assert rendered["html"].count('content="light only"') == 2
    assert "prefers-color-scheme" not in rendered["html"]
