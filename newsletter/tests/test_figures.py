"""Test the measured layout of one story's small chart."""

import pytest

import newsletter.figures as figures


def chart(kind, *points, **changes):
    return {
        "kind": kind,
        "question": "虚构电车的班次比去年多了一半",
        "metric": "虚构班次",
        "unit": "班",
        "period": "2026 年",
        "caption": "每天开出的班次。",
        "alt_text": "虚构电车两年的班次对比",
        "limitations": "",
        "points": [
            {
                "label": label,
                **({"decimal_value": value} if value else {}),
                "citations": ["packet/source"],
            }
            for label, value in points
        ],
        **changes,
    }


def test_bars_share_one_zero_line_and_mark_the_first():
    figure = figures.layout(
        chart("bar", ("甲", "30"), ("乙", "15"), ("丙", "-10"), unit="%")
    )
    assert [
        (row["lead"], row["width"], row["rest"]) for row in figure["rows"]
    ] == [(25, 75, 0), (25, 38, 37), (0, 25, 75)]
    assert [row["value"] for row in figure["rows"]] == ["30%", "15%", "-10%"]
    assert [row["strong"] for row in figure["rows"]] == [True, False, False]
    assert figure["unit"] == ""


def test_the_marked_bar_is_the_subject_and_not_the_largest():
    figure = figures.layout(chart("bar", ("甲", "15"), ("乙", "30")))
    assert [row["strong"] for row in figure["rows"]] == [True, False]
    assert not any(row["gap"] for row in figure["rows"])


def test_a_grouped_comparison_marks_one_method_in_every_group():
    figure = figures.layout(
        chart(
            "bar",
            ("小芯片 新办法", "12"),
            ("小芯片 旧办法", "40"),
            ("大芯片 新办法", "154"),
            ("大芯片 旧办法", "90"),
        )
    )
    rows = figure["rows"]
    assert [row["strong"] for row in rows] == [True, False, True, False]
    assert [row["gap"] for row in rows] == [False, False, True, False]


@pytest.mark.parametrize(
    "labels",
    [
        ("2025 年", "2026 年", "2027 年"),
        ("甲 新", "甲 旧", "乙 新"),
        ("甲 新", "乙 新", "甲 旧", "乙 旧"),
        ("甲 新", "甲 旧", "乙", "丙"),
    ],
)
def test_other_labels_are_a_plain_list(labels):
    figure = figures.layout(
        chart("bar", *((label, str(n + 1)) for n, label in enumerate(labels)))
    )
    assert [row["strong"] for row in figure["rows"]] == [
        index == 0 for index in range(len(labels))
    ]
    assert not any(row["gap"] for row in figure["rows"])


def test_a_tiny_bar_stays_visible_and_every_row_fills_the_width():
    figure = figures.layout(
        chart("bar", ("甲", "100000"), ("乙", "1"), ("丙", "0"))
    )
    for row in figure["rows"]:
        assert row["width"] >= 1
        assert row["lead"] + row["width"] + row["rest"] == 100
    assert figure["rows"][0]["value"] == "100,000 班"


def test_columns_grow_from_zero_with_the_latest_one_strong():
    figure = figures.layout(
        chart("line", ("一月", "20"), ("二月", "10"), ("三月", "0"))
    )
    assert [row["height"] for row in figure["rows"]] == [84, 42, 2]
    assert [row["strong"] for row in figure["rows"]] == [False, False, True]
    # Columns are narrow: the note names the unit once instead.
    assert figure["rows"][0]["value"] == "20" and figure["unit"] == "班"


def test_shares_fill_one_bar_and_a_thin_part_moves_names_below():
    figure = figures.layout(
        chart("share", ("甲", "2"), ("乙", "1"), ("丙", "1"), ("丁", "2"))
    )
    assert sum(row["width"] for row in figure["rows"]) == 100
    assert [row["tone"] for row in figure["rows"]] == [1, 2, 3, 3]
    assert figure["narrow"] is True
    even = figures.layout(chart("share", ("甲", "6"), ("乙", "4")))
    assert even["narrow"] is False


def test_steps_keep_their_order_and_mark_the_new_one():
    figure = figures.layout(
        chart("steps", ("出口商：申请 → 新：先交议会 → 发证", ""))
    )
    (row,) = figure["rows"]
    assert row["label"] == "出口商"
    assert [(s["text"], s["new"], s["first"]) for s in row["steps"]] == [
        ("申请", False, True),
        ("先交议会", True, False),
        ("发证", False, False),
    ]
    assert sum(s["width"] for s in row["steps"]) + 2 * 5 <= 100


@pytest.mark.parametrize(
    ("value", "code"),
    [
        (chart("pie", ("甲", "1"), ("乙", "2")), "figure_kind"),
        (chart("bar", ("甲", "1")), "figure_point_count"),
        (
            chart("line", *((str(i), "1") for i in range(9))),
            "figure_point_count",
        ),
        (chart("bar", ("甲", "0"), ("乙", "0")), "figure_has_no_difference"),
        (chart("bar", ("甲", "1"), ("乙", "")), "figure_has_missing_values"),
        (
            chart("share", ("甲", "1"), ("乙", "-1")),
            "figure_needs_positive_values",
        ),
        (
            chart("line", ("甲", "-1"), ("乙", "1"), ("丙", "2")),
            "figure_needs_positive_values",
        ),
        (chart("steps", ("没有对象的步骤 → 下一步", "")), "figure_step_format"),
        (chart("steps", ("对象：只有一步", "")), "figure_step_format"),
        (
            chart("steps", ("对象：" + "长" * 25 + " → 下一步", "")),
            "figure_step_format",
        ),
        (
            chart("bar", ("甲", "1"), ("乙", "2"), question="长" * 61),
            "figure_text_too_long",
        ),
        (
            chart("bar", ("甲", "1"), ("乙", "2"), limitations="长" * 120),
            "figure_text_too_long",
        ),
    ],
)
def test_a_chart_that_cannot_be_read_at_a_glance_is_refused(value, code):
    with pytest.raises(figures.FigureError, match=code):
        figures.layout(value)


@pytest.mark.parametrize(
    ("body", "repeats"),
    [
        ("去年 1,200 班，今年 1800.5 班。", True),
        ("去年1200班，今年1800.5班。", True),
        ("今年 1800.5 班。", False),
        ("去年 11200 班，今年 1800.55 班。", False),
        ("班次多了一半。", False),
    ],
)
def test_a_chart_only_of_numbers_in_the_text_is_a_repetition(body, repeats):
    value = chart("bar", ("去年", "1200"), ("今年", "1800.5"))
    assert figures.repeats_body(value, [body]) is repeats


def test_plain_text_says_what_the_figure_shows():
    bars = figures.layout(chart("bar", ("去年", "12"), ("今年", "18")))
    assert figures.text_lines(bars) == [
        "图：虚构电车的班次比去年多了一半",
        "  去年：12 班",
        "  今年：18 班",
        "  每天开出的班次。",
    ]
    steps = figures.layout(chart("steps", ("乘客：买票 → 新：刷脸", "")))
    assert "  乘客：买票 → 刷脸" in figures.text_lines(steps)
    columns = figures.layout(
        chart("line", ("一月", "1"), ("二月", "2"), ("三月", "3"))
    )
    assert figures.text_lines(columns)[-1] == "  每天开出的班次。（单位：班）"


@pytest.mark.parametrize(
    "metric,unit,expected",
    [
        ("Cohen's d", "Cohen's d", "指标：Cohen's d · 范围：离线时点"),
        (
            "标准化差异（Cohen's d）",
            "Cohen's d",
            "指标：标准化差异（Cohen's d） · 范围：离线时点",
        ),
        (
            "Difference (Cohen's d)",
            "Cohen's d",
            "指标：Difference (Cohen's d) · 范围：离线时点",
        ),
        (
            "Cohen's d sensitivity",
            "Cohen's d",
            "指标：Cohen's d sensitivity（Cohen's d） · 范围：离线时点",
        ),
        ("响应占比", "%", "指标：响应占比（%） · 范围：离线时点"),
    ],
)
def test_metadata_deduplicates_only_identical_or_parenthesized_unit(
    metric, unit, expected
):
    assert (
        figures.chart_metadata(
            {"metric": metric, "unit": unit, "period": "离线时点"}
        )
        == expected
    )
