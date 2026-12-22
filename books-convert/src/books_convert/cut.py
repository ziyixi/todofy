"""Where a figure or a formula stands on a scanned page: the model says about where, and the ink there says the rest."""

from collections.abc import Sequence
from dataclasses import dataclass
from itertools import pairwise

import pymupdf
from PIL import Image

from books_convert.model import Box
from books_convert.place import Row, Stand

# A page is looked at this many pixels across; the measures below are pixels of it.
_ACROSS = 500
# How far from the model's box a piece may go on, as a share of the page's height.
_REACH = 0.05
# Ink this near is one piece: the parts of a figure, or of a formula from top to bottom.
_CLOSE = 3
# The words of a line stand nearer to each other than this, two columns do not.
_WORDS = 12
# A line that begins this far to the left of a formula is running text.
_INDENT = 15
# About as wide is a letter of the body type.
_LETTER = 5.0
# What stands this far to the side of something else is a piece of its own: no two words of a line are so far apart.
_BESIDE = 25
# Lines that touch are parted where, so many pixels up and down, no row has less ink, and it has much less than usual.
_LOW, _THIN = 5, 0.4


@dataclass(slots=True, frozen=True)
class _Line:
    """Rows of a page with ink in each, and how far to both sides that ink goes on."""

    top: int
    low: int
    left: int
    right: int

    def share(self, top: int, low: int) -> float:
        """How much of its height lies between two rows."""
        return max(0, min(self.low, low) - max(self.top, top)) / (self.low - self.top)


class Ink:
    """What is dark on a page."""

    def __init__(self, page: pymupdf.Page) -> None:
        self._zoom = _ACROSS / max(page.rect.width, 1)
        pix = page.get_pixmap(matrix=pymupdf.Matrix(self._zoom, self._zoom), colorspace=pymupdf.csGRAY, alpha=False)
        drawn = Image.frombytes("L", (pix.width, pix.height), pix.samples)
        # Old paper is no white: ink is what is clearly darker than the lighter part of the page.
        paper = sorted(drawn.resize((40, 40)).tobytes())[1200]
        self._dark = drawn.point(lambda v: 255 if v < paper - 40 else 0)
        self._margin = 0

    def _runs(self, area: tuple[int, int, int, int], gap: int, *, down: bool) -> list[tuple[int, int]]:
        """The rows, or the columns, of an area with ink in them, from and to; fewer than `gap` clear ones between two
        runs do not part them."""
        left, top, right, low = area
        start, size, across = (top, (1, low - top), right - left) if down else (left, (right - left, 1), low - top)
        if min(*size, across) < 1:
            return []
        runs: list[tuple[int, int]] = []
        for at, share in enumerate(self._dark.crop(area).resize(size, Image.Resampling.BOX).tobytes(), start):
            # A single dark pixel is dust.
            if share * across < 1.5 * 255:
                continue
            if runs and at - runs[-1][1] < gap:
                runs[-1] = (runs[-1][0], at + 1)
            else:
                runs.append((at, at + 1))
        return runs

    def _spot(self, box: Box) -> tuple[int, int, int, int] | None:
        """The model's box in pixels; None for one with nothing in it."""
        ends = (self._dark.width, self._dark.height) * 2
        x0, y0, x1, y1 = (min(max(round(v * self._zoom), 0), end) for v, end in zip(box, ends, strict=True))
        return (x0, y0, x1, y1) if x1 - x0 > 1 and y1 - y0 > 1 else None

    def _lines(self, spot: tuple[int, int, int, int], near: int) -> list[_Line]:
        """The lines that stand in the box's columns, in it and a little over and under it."""
        x0, y0, x1, y1 = spot
        reach = round(_REACH * self._dark.height)
        rows = self._runs((x0, max(0, y0 - reach), x1, min(self._dark.height, y1 + reach)), 1, down=True)
        lines = []
        for top, low in rows:
            runs = self._runs((0, top, self._dark.width, low), near, down=False)
            met = [run for run in runs if run[0] < x1 and run[1] > x0] or [(x0, x1)]
            lines.append(_Line(top, low, met[0][0], met[-1][1]))
        return lines

    def _around(self, lines: list[_Line]) -> Box:
        """The box around some lines, with a little air for what the rounding took."""
        left, right = min(line.left for line in lines) - 2, max(line.right for line in lines) + 2
        return (
            left / self._zoom,
            (lines[0].top - 2) / self._zoom,
            right / self._zoom,
            (lines[-1].low + 2) / self._zoom,
        )

    def _parted(self, left: int, top: int, right: int, low: int) -> list[tuple[int, int]]:
        """The lines of an area with ink in all its rows: the tail of a letter often touches the line under it."""
        ink = self._dark.crop((left, top, right, low)).resize((1, low - top), Image.Resampling.BOX).tobytes()
        thin, ends = _THIN * sum(ink) / len(ink), [0]
        for at in range(_LOW, len(ink) - _LOW):
            if ink[at] < thin and ink[at] == min(ink[at - _LOW : at + _LOW + 1]) and at - ends[-1] > _LOW:
                ends.append(at)
        return [(top + a, top + b) for a, b in pairwise([*ends, len(ink)])]

    def rows(self) -> list[Row]:
        """All lines of the page from top to bottom, those that stand side by side from left to right."""
        found, across = [], self._dark.width
        for top, low in self._runs((0, 0, across, self._dark.height), 1, down=True):
            for left, right in self._runs((0, top, across, low), _BESIDE, down=False):
                for run in self._runs((left, top, right, low), 1, down=True):
                    found += [(a, b, left, right) for a, b in self._parted(left, run[0], right, run[1])]
        wide = sorted(left for _, _, left, right in found if right - left > across / 2)
        self._margin = wide[len(wide) // 4] if wide else 0
        return [self._row(*line) for line in found]

    def _row(self, top: int, low: int, left: int, right: int) -> Row:
        area = (left, top, right, low)
        runs = self._runs(area, _WORDS, down=False) or [(left, right)]
        return Row(top, low, self._dark.crop(area).histogram()[255], self._stand(runs), runs[0][0], runs[-1][1])

    def _stand(self, runs: list[tuple[int, int]]) -> Stand:
        """Where a row begins, by the runs of ink in it."""
        inside = [run for run in runs if run[0] > self._margin + 2 * _INDENT]
        if len(inside) == len(runs):
            return Stand.INSIDE
        return Stand.ANYWHERE if inside and len(runs) - len(inside) == 1 else Stand.MARGIN

    def between(self, rows: Sequence[Row], *, beside: bool) -> Box:
        """All that is printed in some rows; `beside` a word that stands at the margin before it."""
        top, low = rows[0].top, max(row.low for row in rows)
        area = (min(row.left for row in rows), top, max(row.right for row in rows), low)
        runs = self._runs(area, _WORDS, down=False)
        while beside and len(runs) > 1 and runs[0][0] <= self._margin + 2 * _INDENT:
            del runs[0]
        ends = (runs[0][0], runs[-1][1]) if runs else (0, self._dark.width)
        return self._around([_Line(top, low, *ends)])

    def dark(self, box: Box) -> int:
        """How many dark pixels a part of the page has."""
        spot = self._spot(box)
        return self._dark.crop(spot).histogram()[255] if spot else 0

    def seen(self, box: Box) -> tuple[int, int]:
        """The rows of a box."""
        return round(box[1] * self._zoom), round(box[3] * self._zoom)

    def figure(self, box: Box) -> Box:
        """A figure whole: every part of it that the box touches, and nothing of a line that it only grazes."""
        spot = self._spot(box)
        lines = self._lines(spot, _CLOSE) if spot else []
        inside = [n for n, line in enumerate(lines) if spot and line.share(spot[1], spot[3]) >= 0.25]
        if not inside:
            return box
        first, last = inside[0], inside[-1]
        while first and lines[first].top - lines[first - 1].low < _CLOSE:
            first -= 1
        while last + 1 < len(lines) and lines[last + 1].top - lines[last].low < _CLOSE:
            last += 1
        return self._around(lines[first : last + 1])

    def formula(self, box: Box) -> tuple[Box, float]:
        """A formula without the running text over and under it, and about how many letters stand in its lines."""
        spot = self._spot(box)
        lines = self._lines(spot, _WORDS) if spot else []
        if spot is None or not (inside := [line for line in lines if line.share(spot[1], spot[3]) >= 0.5]):
            return box, 0
        # Its middle is the highest of the lines that go on least to the left of the box.
        most = max(line.left for line in inside)
        middle = max(
            (line for line in inside if line.left >= min(most, spot[0]) - _INDENT), key=lambda x: x.low - x.top
        )
        edge = min(spot[0], middle.left) - _INDENT
        kept = [middle]
        for beside in (lines[: lines.index(middle)][::-1], lines[lines.index(middle) + 1 :]):
            for line in beside:
                gap = max(line.top, kept[-1].top) - min(line.low, kept[-1].low)
                if line.left < edge or not (line in inside or (gap < _CLOSE and line.share(spot[1], spot[3]) > 0)):
                    break
                kept.append(line)
            kept.sort(key=lambda x: x.top)
        if kept[-1].low - kept[0].top < 0.3 * (spot[3] - spot[1]):
            # It stands within a line of text.
            kept = inside
        return self._around(kept), self._letters(kept)

    def _letters(self, lines: list[_Line]) -> float:
        """About how many letters of the body type the lines have room for."""
        room, low = 0, 0
        left = right = 0
        for line in lines:
            if line.top - low < _CLOSE and low:
                left, right = min(left, line.left), max(right, line.right)
            else:
                room += right - left
                left, right = line.left, line.right
            low = line.low
        return (room + right - left) / _LETTER
