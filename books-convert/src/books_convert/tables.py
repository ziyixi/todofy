"""Rebuilds ruled and tinted tables as rows of cells, and says when it cannot."""

import itertools
import re
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field, replace

from books_convert.columns import lines_between
from books_convert.glyphs import is_big
from books_convert.model import Box, Cell, Line, Span
from books_convert.shapes import Shapes, is_caption, overlap, union, within
from books_convert.survey import Survey


@dataclass(slots=True)
class Table:
    """A table's place and its rows; no rows when its columns could not be told apart."""

    box: Box
    rows: list[list[Cell]] = field(default_factory=list)
    spans: list[Span] = field(default_factory=list)


def _merge(values: list[float], near: float) -> list[float]:
    """Values closer than `near` become one, their middle."""
    out: list[list[float]] = []
    for v in sorted(values):
        if out and v - out[-1][-1] <= near:
            out[-1].append(v)
        else:
            out.append([v])
    return [sum(g) / len(g) for g in out]


def _ruled_areas(shapes: Shapes, seen: Survey) -> list[Box]:
    """Places framed by level rules of one length above each other."""
    groups: list[list[Box]] = []
    joined: list[Box] = []
    for r in sorted(shapes.across, key=lambda b: (round(b[1]), b[0])):
        last = joined[-1] if joined else None
        if last and abs(last[1] - r[1]) < 1.5 and r[0] - last[2] < 6:
            joined[-1] = union(last, r)
        else:
            joined.append(r)
    for r in joined:
        if r[2] - r[0] < 5 * seen.body:
            continue
        for g in groups:
            if abs(g[0][0] - r[0]) < 5 and abs(g[0][2] - r[2]) < 5 and r[1] - g[-1][3] < 40 * seen.pitch:
                g.append(r)
                break
        else:
            groups.append([r])
    return [
        (g[0][0], g[0][1], g[0][2], g[-1][3]) for g in groups if len(g) >= 2 and g[-1][1] - g[0][1] > 1.1 * seen.body
    ]


def _tinted_areas(shapes: Shapes, seen: Survey) -> list[Box]:
    """Tinted boxes side by side and below each other, as cells are drawn."""
    boxes = [t for t in shapes.tints if t[3] - t[1] < 14 * seen.pitch]
    out = []
    left = list(boxes)
    while left:
        area, group = left[0], [left.pop(0)]
        grew = True
        while grew:
            grew = False
            for t in list(left):
                if overlap(area, t, 2.5):
                    area = union(area, t)
                    group.append(t)
                    left.remove(t)
                    grew = True
        beside = any(abs(a[1] - b[1]) < 2 and a[2] <= b[0] + 2 for a in group for b in group)
        if len(group) >= 4 and beside:
            out.append(area)
    return out


def _apart(box: Box, shapes: Shapes, spans: list[Span], seen: Survey) -> list[Box]:
    """Two tables of one width under each other are one frame of rules; the caption between them parts them. The rule
    above a chapter's title adorns the page and is no part of the table that follows."""
    lines = lines_between([s for s in spans if within(s, box, 1)], [], seen)
    level = sorted(r[1] for r in shapes.across if overlap(r, box, 1))
    for li in lines:
        above = [y for y in level if y < li.y0 + 2]
        below = [y for y in level if y > li.y1 - 2]
        if len(below) < 2 or not above:
            continue
        rest = (box[0], below[0] - 1, box[2], box[3])
        if len(above) > 1 and is_caption(li.text):
            return [(box[0], box[1], box[2], above[-1] + 1), *_apart(rest, shapes, spans, seen)]
        if len(above) == 1 and li.size > 1.5 * seen.body:
            return _apart(rest, shapes, spans, seen)
    return [box]


def _is_code(box: Box, shapes: Shapes, spans: list[Span]) -> bool:
    """Whether the rules frame a listing: nothing but code between them, and no cells."""
    if any(
        box[0] + 6 < x < box[2] - 6 for r in shapes.down + shapes.tints if overlap(r, box, -1) for x in (r[0], r[2])
    ):
        return False
    inner = [s for s in spans if within(s, box, 1)]
    letters = sum(len(s.text.strip()) for s in inner)
    return letters > 0 and sum(len(s.text.strip()) for s in inner if s.mono) > 0.97 * letters


def areas(shapes: Shapes, spans: list[Span], seen: Survey) -> list[Box]:
    """Where tables may stand."""
    ruled = [part for box in _ruled_areas(shapes, seen) for part in _apart(box, shapes, spans, seen)]
    ruled = [box for box in ruled if not _is_code(box, shapes, spans)]
    found = ruled + _tinted_areas(shapes, seen) + shapes.grids
    out: list[Box] = []
    for box in sorted(found, key=lambda b: b[1]):
        hit = next((k for k, o in enumerate(out) if overlap(o, box, -2)), None)
        if hit is None:
            out.append(box)
        else:
            out[hit] = union(out[hit], box)
    return out


def _gaps(lines: list[Line], box: Box, seen: Survey, least: float = 0.5) -> list[float]:
    """Column borders where no rule draws them: empty strips that run through the rows."""
    words: list[tuple[float, float]] = []
    for line in lines:
        run: list[float] | None = None
        for s in line.spans:
            if not s.text.strip():
                continue
            if run and s.x0 - run[1] < 0.55 * s.size:
                run[1] = max(run[1], s.x1)
            else:
                run = [s.x0, s.x1]
                words.append((run[0], run[1]))
            words[-1] = (run[0], run[1])
    if not words:
        return []
    step = 1.0
    n = int((box[2] - box[0]) / step) + 1
    cover = [0] * n
    for a, b in words:
        for i in range(max(0, int((a - box[0]) / step)), min(n, int((b - box[0]) / step) + 1)):
            cover[i] += 1
    allowed = int(0.25 * len(lines)) if len(lines) >= 8 else round(0.12 * len(lines))
    cuts, i = [], 0
    while i < n:
        if cover[i] > allowed:
            i += 1
            continue
        k = i
        while k + 1 < n and cover[k + 1] <= allowed:
            k += 1
        if i > 0 and k < n - 1 and (k - i + 1) * step >= least * seen.body:
            cuts.append(box[0] + (i + k) / 2 * step)
        i = k + 1
    return cuts


def _tiled(box: Box, tints: list[Box]) -> bool:
    """Whether tinted cells fill the table: then their edges are all its columns."""
    return sum((t[2] - t[0]) * (t[3] - t[1]) for t in tints) > 0.7 * (box[2] - box[0]) * (box[3] - box[1])


def _wraps(upper: list[Line], lower: list[Line], cuts: list[float], right: float) -> int:
    """Votes, a column each, on whether its cell goes on in the next printed line: its first word had no room above."""
    votes = 0
    filled = {sum(1 for c in cuts if c <= p.x0 + 1) for li in lower for p in _parts(li, cuts)}
    if 0 in filled and len(cuts) > 2 and len(filled) > 0.6 * (len(cuts) + 1):
        return -len(cuts)  # words in nearly every column: a row of its own
    for col, edge in enumerate([*cuts, right]):
        above = [p for li in upper for p in _parts(li, cuts) if sum(1 for c in cuts if c <= p.x0 + 1) == col]
        below = [p for li in lower for p in _parts(li, cuts) if sum(1 for c in cuts if c <= p.x0 + 1) == col]
        if above and below:
            first = min(below, key=lambda p: p.x0)
            word = len(first.text.split(" ")[0]) / max(len(first.text), 1) * (first.x1 - first.x0)
            goes_on = max(p.x1 for p in above) + word > edge - 6 and any(c.isalpha() for c in first.text)
            votes += 1 if goes_on else -1
    return votes


def _bands(ys: list[float], lines: list[Line], cuts: list[float], pitch: float, right: float) -> list[list[Line]]:
    """The lines of each row: rules part rows, and between two rules a line that no cell wraps into opens one."""
    out: list[list[Line]] = []
    edges = [*ys, float("inf")]
    ruled = [
        [li for li in lines if a - 1 <= (li.y0 + li.y1) / 2 < b - 1]
        for a, b in zip([float("-inf"), *ys], edges, strict=True)
    ]
    for band in (_label_first(r, cuts) for r in ruled if r):
        above: list[Line] = []
        base_above = 0.0
        for base in _bases(band):
            row = [li for li in band if abs(li.base - base) < 3]
            first = any(li.x0 < cuts[0] for li in row) if cuts else True
            close = bool(above) and base - base_above < 1.35 * pitch
            if close and _wraps(above, row, cuts, right) >= (0 if first else -1):
                out[-1].extend(row)
            else:
                out.append(list(row))
            above, base_above = row, base
    return out


def _label_first(band: list[Line], cuts: list[float]) -> list[Line]:
    """A label set at half height beside several rows moves up to the first of them."""
    label = [li for li in band if cuts and li.x1 <= cuts[0] + 1]
    if len(label) != 1:
        return band
    rows = [li for li in band if li is not label[0]]
    bases = _bases(rows)
    if len(bases) < 2 or any(li.x0 < cuts[0] for li in rows) or not bases[0] + 1 < label[0].base < bases[-1]:
        return band
    return sorted([replace(label[0], base=bases[0]), *rows], key=lambda li: (li.base, li.x0))


def _bases(lines: list[Line]) -> list[float]:
    return _merge([li.base for li in lines], 2.5)


def _place(row: list[Line], cuts: list[float]) -> tuple[dict[int, tuple[int, list[Line]]], int]:
    """The lines of a row by column, with how many columns each cell spans; and how many runs fit no column."""
    cells: dict[int, tuple[int, list[Line]]] = {}
    torn = 0
    for line in row:
        for part in _parts(line, cuts):
            first = sum(1 for c in cuts if c <= part.x0 + 1)
            last = sum(1 for c in cuts if c < part.x1 - 1)
            span = last - first + 1
            if span > 1 and len(row) > 1 and any(k != first for k in cells):
                torn += 1
            held = cells.get(first)
            cells[first] = (max(span, held[0] if held else 1), [*(held[1] if held else []), part])
    return cells, torn


def _parts(line: Line, cuts: list[float]) -> list[Line]:
    """A printed line cut at the column borders that no word crosses."""
    groups: list[list[Span]] = []
    for s in line.spans:
        prev = groups[-1][-1] if groups else None
        cut = (
            prev is not None
            and s.x0 - prev.x1 > 0.28 * s.size
            and any(prev.x1 <= c + 1 and s.x0 >= c - 1 for c in cuts)
        )
        if prev is None or cut:
            groups.append([s])
        else:
            groups[-1].append(s)
    return [Line(line.base, g).settle() for g in groups if any(s.text.strip() for s in g)]


def _on_border(blank: Span, upright: list[tuple[float, float, float]]) -> bool:
    middle = (blank.y0 + blank.y1) / 2
    return any(blank.x0 - 1 < x < blank.x1 + 1 and top <= middle <= foot for x, top, foot in upright)


def build(box: Box, spans: list[Span], shapes: Shapes, seen: Survey, cell_html: Callable[[list[Line]], str]) -> Table:
    """The rows and cells of one table."""
    inner = [s for s in spans if within(s, box, 1)]
    table = Table(box, spans=inner)
    lines = lines_between(inner, [], seen)
    if len(lines) < 2 or any(is_caption(li.text) for li in lines[:1]):
        return table
    if sum(1 for s in inner if is_big(s)) > 1:
        return table  # built-up fractions in the cells
    lines.sort(key=lambda li: (li.base, li.x0))
    tinted = [t for t in shapes.tints if overlap(t, box, -1)]
    upright = [
        (x, r[1], r[3]) for r in [*tinted, *(r for r in shapes.down if overlap(r, box, 2))] for x in (r[0], r[2])
    ]
    for li in lines:
        # A blank printed over the border of two cells does not join them.
        li.spans = [s for s in li.spans if s.text.strip() or not _on_border(s, upright)]
    cuts = [x for x in _merge([x for x, *_ in upright], 4) if box[0] + 6 < x < box[2] - 6]
    if not cuts:
        cuts = _gaps(lines, box, seen)
    elif not _tiled(box, tinted) and (rows := len(_bases(lines))) >= 6:
        # Some tables draw a rule only between groups of columns.
        cuts = sorted(
            cuts
            + [
                g
                for g in _gaps(lines, box, seen, 0.5 if rows > 9 else 0.8)
                if min(abs(g - c) for c in cuts) > 0.8 * seen.body
            ]
        )
    if not cuts or len(cuts) > 24:
        return table
    level = [r[1] for r in shapes.across if overlap(r, box, 1) and r[2] - r[0] > 0.5 * (box[2] - box[0])]
    level += [t[1] for t in tinted]
    ys = _merge(level, 3)
    bands = _bands(ys, lines, cuts, seen.pitch, box[2])
    torn = 0
    for n, band in enumerate(bands):
        placed, bad = _place(sorted(band, key=lambda li: (li.base, li.x0)), cuts)
        torn += bad
        table.rows.append(_row(placed, len(cuts) + 1, cell_html, head=_is_head(n, band, ys, bands)))
    filled = Counter(sum(1 for c in row if c.html) for row in table.rows)
    if torn > 0.12 * len(lines) or not filled or max(filled) < 2 or len(table.rows) < 2:
        table.rows = []
    return table


def is_dense(table: Table, seen: Survey) -> bool:
    """Whether what stands in a table's place is no prose: short pieces, several to a line."""
    lines = lines_between(table.spans, [], seen)
    if len(lines) < 3:
        return False
    pieces = 0
    for li in lines:
        ink = [s for s in li.spans if s.text.strip()]
        pieces += 1 + sum(1 for a, b in itertools.pairwise(ink) if b.x0 - a.x1 > 0.9 * seen.body)
    return pieces / len(lines) > 2


def _is_head(n: int, band: list[Line], ys: list[float], bands: list[list[Line]]) -> bool:
    """The rows above the first inner rule, or a first row set bold, name the columns."""
    base = band[0].base
    if len(ys) >= 3 and base < ys[1] + 1 and len(bands) > 2:
        return n < 3
    return n == 0 and all(li.share("bold") > 0.6 for li in band)


def _row(
    placed: dict[int, tuple[int, list[Line]]], width: int, cell_html: Callable[[list[Line]], str], *, head: bool
) -> list[Cell]:
    row: list[Cell] = []
    k = 0
    while k < width:
        if k in placed:
            span, lines = placed[k]
            # A wider line of a stacked label cannot cover the next cell in this row.
            span = min([span, *(other - k for other in placed if other > k)])
            row.append(Cell(re.sub(r"\s+", " ", cell_html(lines)).strip(), head, cols=span))
            k += span
        else:
            row.append(Cell("", head))
            k += 1
    return row
