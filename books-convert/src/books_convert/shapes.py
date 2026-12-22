"""Sorts a page's drawings: which are figures, which are the rules and tints of a table, and which only decorate."""

import re
from dataclasses import dataclass, field

from books_convert.model import Box, Span
from books_convert.read import Page
from books_convert.survey import Survey, is_page_rule

_LABEL = (
    r"(?:(?i:fig(?:ure)?s?|table|tab|listing|algorithm|exhibit|chart|plate)\.?\s*(?:\d+|[A-Z][.\-]?\d+|[IVX]+\b)"
    r"|[图表圖]\s*[\dA-Z一二三四五六七八九十]+)(?:[.\-–]\d+)*[a-z]?"
)
# "Table 2 summarizes" and "Figure 3, we" open sentences, not captions.
_CAPTION = re.compile(rf"^\s*{_LABEL}(?!\w|\s*[,;)]|\s+[a-z(])")


@dataclass(slots=True)
class Shapes:
    """The drawings of a page by what they do."""

    figures: list[Box] = field(default_factory=list)
    across: list[Box] = field(default_factory=list)  # thin level rules
    down: list[Box] = field(default_factory=list)  # thin upright rules
    tints: list[Box] = field(default_factory=list)  # light boxes with text on them
    grids: list[Box] = field(default_factory=list)  # places drawn with nothing but boxes and rules


def overlap(a: Box, b: Box, pad: float = 0) -> bool:
    """Whether two boxes touch when each is widened by `pad`."""
    return a[0] <= b[2] + pad and b[0] <= a[2] + pad and a[1] <= b[3] + pad and b[1] <= a[3] + pad


def within(span: Span, box: Box, pad: float = 1.5) -> bool:
    """Whether the middle of a run of text lies in a box."""
    x, y = (span.x0 + span.x1) / 2, (span.y0 + span.y1) / 2
    return box[0] - pad <= x <= box[2] + pad and box[1] - pad <= y <= box[3] + pad


def within_box(inner: Box, box: Box, pad: float = 1.5) -> bool:
    """Whether one box lies in another."""
    return (
        box[0] - pad <= inner[0] and inner[2] <= box[2] + pad and box[1] - pad <= inner[1] and inner[3] <= box[3] + pad
    )


def union(a: Box, b: Box) -> Box:
    """The smallest box around two."""
    return (min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3]))


def cluster(boxes: list[Box], gap: float) -> list[Box]:
    """Merge boxes that lie closer than `gap` until none do."""
    out: list[Box] = []
    for box in sorted(boxes, key=lambda b: (b[1], b[0])):
        here = box
        while True:
            near = [o for o in out if overlap(o, here, gap)]
            if not near:
                break
            for o in near:
                here = union(here, o)
            out = [o for o in out if o not in near]
        out.append(here)
    return out


def _is_paper(box: Box, page: Page) -> bool:
    """A tint under the whole page, a frame around it, or a shape drawn outside it."""
    if box[2] < 0 or box[3] < 0 or box[0] > page.width or box[1] > page.height:
        return True
    return box[2] - box[0] > 0.9 * page.width and box[3] - box[1] > 0.7 * page.height


def _underlines(rule: Box, page: Page) -> bool:
    """Whether a level rule is the underline of the words right above it."""
    return any(
        0 < rule[1] - s.base < 0.35 * s.size + 1 and s.x0 - 2 <= rule[0] and rule[2] <= s.x1 + 2 for s in page.spans
    )


def _split(page: Page, seen: Survey) -> tuple[Shapes, list[Box], list[Box]]:
    """Rules and tints on one side; on the other what is certainly drawn, and plain boxes that may belong to it."""
    out, ink, loose = Shapes(), [], []
    for d in page.drawings:
        box, w, h = d.box, d.box[2] - d.box[0], d.box[3] - d.box[1]
        if _is_paper(box, page) or (d.fill is not None and d.fill > 0.995):
            continue
        if h < 2.6 and w > 12 and d.plain:
            if not _underlines(box, page) and not is_page_rule(seen, box):
                out.across.append(box)
        elif w < 2.6 and h > 5 and d.plain:
            out.down.append(box)
        elif d.plain and d.fill is not None and d.fill > 0.72 and w > 30 and h > 0.8 * seen.body:
            out.tints.append(box)
        elif (w < 3 and h < 3) or d.plain:
            loose.append(box)
        else:
            ink.append(box)
    return out, ink, loose


def is_caption(text: str) -> bool:
    """Whether a line opens the caption of a figure or a table."""
    return bool(_CAPTION.match(text))


def _grow(figure: Box, page: Page, seen: Survey) -> Box:
    """Take in the words printed on a figure and the small labels around it, never the prose or its caption."""
    texts = [s for s in page.spans if s.text.strip()]
    grown = figure
    for s in texts:
        if (
            overlap(s.box, figure, -1)
            and s.size <= 1.6 * seen.body
            and not (is_caption(s.text) and s.y0 > figure[3] - 12)
        ):
            wide = s.x1 - s.x0 > 1.3 * (figure[2] - figure[0]) + 20
            grown = grown if wide else union(grown, s.box)
    for _ in range(2):
        for s in texts:
            label = s.size < 0.93 * seen.body or not s.upright
            if (
                label
                and len(s.text.strip()) < 60
                and overlap(s.box, grown, 9)
                and s.x0 > grown[0] - 60
                and s.x1 < grown[2] + 60
                and not is_caption(s.text)
            ):
                grown = union(grown, s.box)
    return grown


def _only_framed(figure: Box, page: Page, drawn: list[Box]) -> bool:
    """Whether a supposed figure is no more than text in a frame: every shape in it is the frame or part of it."""
    w, h = figure[2] - figure[0], figure[3] - figure[1]
    for b in drawn:
        if not overlap(b, figure, -1) or not within_box(b, figure, 3):
            continue
        frame = b[2] - b[0] > 0.9 * w and (b[3] - b[1] > 0.6 * h or b[3] - b[1] < 2.6 * 12)
        if not frame:
            return False
    inside = [s for s in page.spans if s.text.strip() and within(s, figure)]
    return sum(len(s.text) for s in inside) > 8 or (bool(inside) and all(s.mono for s in inside))


def _side_by_side(a: Box, b: Box, gap: float) -> bool:
    """Whether two boxes stand next to each other at the same height."""
    apart = max(a[0], b[0]) - min(a[2], b[2])
    shared = min(a[3], b[3]) - max(a[1], b[1])
    return apart < gap and shared > 0.5 * min(a[3] - a[1], b[3] - b[1])


def _in_a_row(figures: list[Box], page: Page, seen: Survey) -> list[Box]:
    """Parts of one drawing that stand side by side with no text between them become one figure."""
    out: list[Box] = []
    for box in sorted(figures, key=lambda b: b[0]):
        here = box
        for o in list(out):
            both = union(o, here)
            between = [
                s for s in page.spans if s.text.strip() and within(s, both) and not within(s, o) and not within(s, here)
            ]
            if _side_by_side(o, here, 2.5 * seen.body) and not between:
                out.remove(o)
                here = both
        out.append(here)
    return sorted(out, key=lambda b: (b[1], b[0]))


def sort_shapes(page: Page, seen: Survey) -> Shapes:
    """The page's figures, with everything printed on them, and the rules and tints outside them."""
    out, ink, loose = _split(page, seen)
    pictures = [b for b in page.pictures if not _is_paper(b, page) or not page.spans]
    figures = cluster(ink + pictures, 10)
    # Boxes, bars and frames join a figure they touch; several of them alone are a diagram.
    figures = cluster(figures + loose, 8)
    if not page.pictures:
        framed = [f for f in figures if _only_framed(f, page, ink + loose)]
        figures = [f for f in figures if f not in framed]
        # A frame beside a drawing is one of its boxes.
        figures += [f for f in framed if any(_side_by_side(f, o, 3 * seen.body) for o in figures)]
    figures = [f for f in figures if f[2] - f[0] > 2.2 * seen.body and f[3] - f[1] > 1.4 * seen.body]
    for _ in range(2):
        rules = [
            r
            for r in out.across + out.down + out.tints
            for f in figures
            if overlap(r, f, 4) and r[2] - r[0] < 1.6 * (f[2] - f[0]) + 40
        ]
        figures = cluster(figures + [r for r in rules if (r[3] - r[1]) < 0.6 * page.height], 4) if figures else []
    figures = _in_a_row(cluster([_grow(f, page, seen) for f in figures], 3), page, seen)
    grids = [f for f in figures if not any(overlap(b, f, -1) for b in ink + pictures)]
    out.grids = [f for f in grids if sum(1 for s in page.spans if s.text.strip() and within(s, f)) >= 6]
    figures = [f for f in figures if f not in out.grids]
    out.figures = [f for f in figures if f[2] - f[0] > 3 * seen.body and f[3] - f[1] > 1.6 * seen.body]
    free = [b for b in out.figures]
    out.across = [r for r in out.across if not any(overlap(r, f, 1) for f in free)]
    out.down = [r for r in out.down if not any(overlap(r, f, 1) for f in free)]
    out.tints = [r for r in out.tints if not any(overlap(r, f, -1) for f in free)]
    return out
