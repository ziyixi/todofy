"""Lay out one story's small chart as the numbers an HTML table needs.

Mail clients drop SVG and data images, so a figure is drawn with table cells
whose widths and heights are computed here. A figure that cannot be drawn
clearly is refused rather than squeezed in; its story stands without it.
"""

from __future__ import annotations

import decimal
import re

import newsletter.types as types

MAX_FIGURES = 4
# A longer list is a table, not a glance.
_POINTS = {"bar": (2, 6), "line": (3, 8), "share": (2, 4), "steps": (1, 3)}
_STEPS = (2, 4)
MAX_STEP_CHARS = 24
MAX_TITLE_CHARS = 60
MAX_NOTE_CHARS = 120
NEW_STEP = "新："
MAX_ROW_UNIT_CHARS = 4
_SYMBOLS = frozenset({"%", "％", "‰", "°C"})
_COLUMN_PIXELS = 84
_GROUPED = re.compile(r"(\S.*?)\s*[\s·，：]\s*([^\s·，：]+)")
# Below this share a name no longer fits under its own segment.
_NARROW = 18


class FigureError(ValueError):
    """A chart that the mail layout cannot show clearly."""


def _shown_unit(chart: types.Payload) -> str:
    """The unit beside each number, or "" when the note carries it once."""
    unit = str(chart["unit"]).strip()
    if unit in _SYMBOLS:
        return unit
    short = chart["kind"] != "line" and len(unit) <= MAX_ROW_UNIT_CHARS
    return " " + unit if short else ""


def _amount(value: str, unit: str) -> str:
    return format(decimal.Decimal(value), ",f") + unit


def _values(chart: types.Payload) -> list[decimal.Decimal]:
    values = [point.get("decimal_value") for point in chart["points"]]
    if any(value is None for value in values):
        raise FigureError("figure_has_missing_values")
    return [decimal.Decimal(str(value)) for value in values]


def _percent(part: decimal.Decimal, whole: decimal.Decimal) -> int:
    return int((part * 100 / whole).to_integral_value(decimal.ROUND_HALF_UP))


def _groups(labels: list[str]) -> list[tuple[str, str]]:
    """Split "design method" labels when every design has every method."""
    parts = [_GROUPED.fullmatch(label) for label in labels]
    pairs = [(part[1], part[2]) for part in parts if part]
    heads = {head for head, _ in pairs}
    tails = {tail for _, tail in pairs}
    complete = len(set(pairs)) == len(labels) == len(heads) * len(tails)
    # Rows of one group must also stand together to be read as one.
    runs = sum(
        index == 0 or pairs[index - 1][0] != head
        for index, (head, _) in enumerate(pairs)
    )
    if not complete or min(len(heads), len(tails)) < 2 or runs != len(heads):
        return []
    return pairs


def _bars(
    chart: types.Payload, values: list[decimal.Decimal]
) -> list[types.Payload]:
    """Measure every bar from one zero line, left of it when negative.

    The color follows what the first row names, which the writer is asked to
    make the story's subject. In a grouped comparison that is its method in
    every group, never whichever single number happens to be the largest.
    """
    low = min(decimal.Decimal(0), *values)
    high = max(decimal.Decimal(0), *values)
    if low == high:
        raise FigureError("figure_has_no_difference")
    span = high - low
    unit = _shown_unit(chart)
    groups = _groups([str(point["label"]).strip() for point in chart["points"]])
    rows: list[types.Payload] = []
    for index, (point, value) in enumerate(
        zip(chart["points"], values, strict=True)
    ):
        lead = _percent(min(value, decimal.Decimal(0)) - low, span)
        width = max(1, _percent(abs(value), span))
        lead = min(lead, 100 - width)
        rows.append(
            {
                "label": point["label"],
                "value": _amount(point["decimal_value"], unit),
                "lead": lead,
                "width": width,
                "rest": 100 - lead - width,
                "strong": groups[index][1] == groups[0][1]
                if groups
                else index == 0,
                "gap": bool(groups)
                and index > 0
                and groups[index][0] != groups[index - 1][0],
            }
        )
    return rows


def _columns(
    chart: types.Payload, values: list[decimal.Decimal]
) -> list[types.Payload]:
    """Measure every column from zero, the latest one emphasized."""
    high = max(values)
    if min(values) < 0 or high == 0:
        raise FigureError("figure_needs_positive_values")
    share = 100 // len(values)
    return [
        {
            "label": point["label"],
            "value": _amount(point["decimal_value"], _shown_unit(chart)),
            "width": share,
            "height": max(2, _percent(value, high) * _COLUMN_PIXELS // 100),
            "strong": index == len(values) - 1,
        }
        for index, (point, value) in enumerate(
            zip(chart["points"], values, strict=True)
        )
    ]


def _share(
    chart: types.Payload, values: list[decimal.Decimal]
) -> list[types.Payload]:
    """Split one bar by each part's size; the parts are the whole."""
    whole = sum(values, decimal.Decimal(0))
    if min(values) <= 0:
        raise FigureError("figure_needs_positive_values")
    widths = [max(1, _percent(value, whole)) for value in values]
    widths[widths.index(max(widths))] += 100 - sum(widths)
    return [
        {
            "label": point["label"],
            "value": _amount(point["decimal_value"], _shown_unit(chart)),
            "width": width,
            "tone": min(index, 2) + 1,
        }
        for index, (point, width) in enumerate(
            zip(chart["points"], widths, strict=True)
        )
    ]


def step_row(label: str) -> tuple[str, list[types.Payload]]:
    """Read "who: step → step", with a changed step opening with 新：."""
    name, found, rest = label.partition("：")
    steps = [step.strip() for step in rest.split("→")]
    if (
        not found
        or not name.strip()
        or not _STEPS[0] <= len(steps) <= _STEPS[1]
    ):
        raise FigureError("figure_step_format")
    result = []
    for step in steps:
        text = step.removeprefix(NEW_STEP).strip()
        if not text or len(text) > MAX_STEP_CHARS:
            raise FigureError("figure_step_format")
        result.append({"text": text, "new": step.startswith(NEW_STEP)})
    return name.strip(), result


def _steps(chart: types.Payload) -> list[types.Payload]:
    rows = []
    for point in chart["points"]:
        name, steps = step_row(point["label"])
        width = (100 - 5 * (len(steps) - 1)) // len(steps)
        rows.append(
            {
                "label": name,
                "steps": [
                    {**step, "width": width, "first": index == 0}
                    for index, step in enumerate(steps)
                ],
            }
        )
    return rows


def layout(chart: types.Payload) -> types.Payload:
    """Return the figure's title, note and measured rows, or refuse it."""
    kind = chart["kind"]
    if kind not in _POINTS:
        raise FigureError("figure_kind")
    least, most = _POINTS[kind]
    if not least <= len(chart["points"]) <= most:
        raise FigureError("figure_point_count")
    note = chart["caption"] + (chart.get("limitations") or "")
    if len(chart["question"]) > MAX_TITLE_CHARS or len(note) > MAX_NOTE_CHARS:
        raise FigureError("figure_text_too_long")
    if kind == "steps":
        rows = _steps(chart)
    else:
        values = _values(chart)
        rows = {"bar": _bars, "line": _columns, "share": _share}[kind](
            chart, values
        )
    return {
        "kind": kind,
        "title": chart["question"],
        "note": note,
        "alt_text": chart["alt_text"],
        "unit": "" if kind == "steps" or _shown_unit(chart) else chart["unit"],
        "narrow": kind == "share"
        and min(row["width"] for row in rows) < _NARROW,
        "rows": rows,
    }


def chart_metadata(chart: types.Payload) -> str:
    """Describe the measure without repeating units included in its name."""
    metric, unit = chart["metric"].strip(), chart["unit"].strip()
    included = metric == unit or any(
        metric.endswith(f"{left}{unit}{right}")
        for left, right in (("（", "）"), ("(", ")"))
    )
    measure = metric if included else f"{metric}（{unit}）"
    return f"指标：{measure} · 范围：{chart['period']}"


def repeats_body(chart: types.Payload, texts: list[str]) -> bool:
    """Whether the story's text already gives every number in the chart."""
    if chart["kind"] == "steps":
        return False
    # 1,872 reads as 1872, while a Chinese comma still separates two numbers.
    body = "".join(texts).replace(",", "")
    shown = [
        format(abs(decimal.Decimal(point["decimal_value"])), "f")
        for point in chart["points"]
        if point.get("decimal_value") is not None
    ]
    return bool(shown) and all(
        re.search(rf"(?<![\d.]){re.escape(value)}(?!\.?\d)", body)
        for value in shown
    )


def text_lines(figure: types.Payload) -> list[str]:
    """The same figure for the plain-text part."""
    lines = [f"图：{figure['title']}"]
    for row in figure["rows"]:
        if figure["kind"] == "steps":
            steps = " → ".join(step["text"] for step in row["steps"])
            lines.append(f"  {row['label']}：{steps}")
        else:
            lines.append(f"  {row['label']}：{row['value']}")
    unit = f"（单位：{figure['unit']}）" if figure["unit"] else ""
    lines.append(f"  {figure['note']}{unit}")
    return lines
