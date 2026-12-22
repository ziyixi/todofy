"""Finds the formulas that stand on lines of their own, with every fraction, limit and matrix row of theirs."""

import re

from books_convert.glyphs import is_big
from books_convert.model import Box, Line, Span
from books_convert.shapes import is_caption, union
from books_convert.survey import Survey

# The words a formula may hold.
_WORDS_OF_FORMULAS = (
    "log exp sin cos tan sinh cosh tanh lim max min sup inf arg argmax argmin det dim ker rank tr var cov corr "
    "diag sgn sign mod gcd deg softmax relu if for and where otherwise with else when all then subject such that "
    "new old true false"
)
_NAMES = frozenset(_WORDS_OF_FORMULAS.split())
_WORD = re.compile(r"[^\W\d_]{3,}")
_NUMBERED = re.compile(r"\((?:[A-Z]\.?)?\d+(?:[.\-]\d+)*[a-z]?\)$")
_RELATION = re.compile(r"[=<>≤≥≈≡∼≃≅∝→←↔⇒⇔∈⊂⊆∀∃≠≜≪≫↦+−×∑∏∫]")


def _words(line: Line) -> int:
    """How many letters stand in words of the language."""
    text = "".join(" " if s.math else s.text for s in line.spans)
    return sum(len(w) for w in _WORD.findall(text) if w.lower() not in _NAMES)


def _is_core(line: Line, x0: float, x1: float, seen: Survey) -> bool:
    """A line that is surely a formula."""
    letters = _words(line)
    if is_caption(line.text) or line.share("mono") > 0.4:
        return False
    inset = line.x0 > x0 + 1.2 * seen.body
    if any(is_big(s) for s in line.spans) and letters < (12 if inset else 6):
        return True
    if not inset or not _RELATION.search(line.text):
        return False
    if _NUMBERED.search(line.text) and line.x1 > x1 - 1.5 * seen.body and letters < 40:
        return True
    if letters < 4 and "=" in line.text and line.x1 < x1 - 1.2 * seen.body:
        return True
    return line.share("math") > 0.3 and letters < 10


def _box(line: Line) -> Box:
    return (line.x0, line.y0, line.x1, line.y1)


def _belongs(line: Line, area: Box, x0: float, seen: Survey) -> bool:
    """Whether a line is a piece of the formula in `area`: inside its height, or a small rest just above or below."""
    middle = (line.y0 + line.y1) / 2
    letters = _words(line)
    if area[1] - 1 <= middle <= area[3] + 1:
        return letters < 25 or line.x0 > x0 + 1.2 * seen.body
    away = max(area[1] - line.y1, line.y0 - area[3])
    if letters >= 6 or is_caption(line.text):
        return False
    scrap = len(line.text) < 30 and line.x0 > x0 + 0.8 * seen.body
    reach = 0.55 if line.size < 0.8 * seen.body else 0.25
    return scrap and away < reach * seen.pitch and line.share("mono") < 0.5


def displays(lines: list[Line], x0: float, x1: float, seen: Survey) -> list[tuple[Box, list[Line]]]:
    """The formulas among the lines of one column, each with its box and its lines."""
    out: list[tuple[Box, list[Line]]] = []
    left = sorted(lines, key=lambda li: li.y0)
    while core := next((li for li in left if _is_core(li, x0, x1, seen)), None):
        left.remove(core)
        area, group = _box(core), [core]
        grew = True
        while grew:
            grew = False
            for li in list(left):
                near = li.y0 - area[3] < 0.75 * seen.pitch and area[1] - li.y1 < 0.75 * seen.pitch
                if near and (_is_core(li, x0, x1, seen) or _belongs(li, area, x0, seen)):
                    area = union(area, _box(li))
                    group.append(li)
                    left.remove(li)
                    grew = True
        out.append((area, sorted(group, key=lambda li: (round(li.base), li.x0))))
    return out


def cut_number(group: list[Line], box: Box, seen: Survey) -> tuple[str, Box]:
    """The number printed at the right of a formula, and the formula's box without it."""
    for li in group:
        ink = [s for s in li.spans if s.text.strip()]
        k = next(
            (k for k in range(len(ink)) if _NUMBERED.fullmatch("".join(s.text for s in ink[k:]).replace(" ", ""))), None
        )
        if k is None:
            continue
        rest = [s for one in group for s in one.spans if s.text.strip() and s not in ink[k:]]
        if rest and ink[k].x0 - max(s.x1 for s in rest) > 1.2 * seen.body:
            return "".join(s.text for s in ink[k:]).strip(), (box[0], box[1], max(s.x1 for s in rest), box[3])
    return "", box


def mark_fractions(spans: list[Span], bars: list[Box], seen: Survey) -> None:
    """Find the small fractions that stand inside a sentence: letters right over and right under a short rule."""
    for n, bar in enumerate(bars, 1):
        if not 2 < bar[2] - bar[0] < 9 * seen.body or bar[3] - bar[1] > 1.3:
            continue
        near = [
            s
            for s in spans
            if s.text.strip() and s.size < 0.95 * seen.body and bar[0] - 2 < (s.x0 + s.x1) / 2 < bar[2] + 2
        ]
        over = [s for s in near if 0 < bar[1] - s.base < 0.75 * s.size]
        under = [s for s in near if 0.4 * s.size < s.base - bar[3] < 1.3 * s.size]
        if over and under:
            for s in over:
                s.fraction = n
            for s in under:
                s.fraction = -n
