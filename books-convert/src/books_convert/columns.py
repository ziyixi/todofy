"""Finds the columns of a page and puts what stands on it in reading order."""

from collections import Counter
from dataclasses import dataclass

from books_convert.glyphs import is_big
from books_convert.model import Box, Line, Span, left
from books_convert.survey import Survey


@dataclass(slots=True)
class Item:
    """Something with a place on the page: a printed line, or a figure or table already taken out of the text."""

    box: Box
    line: Line | None = None
    thing: object = None


@dataclass(slots=True)
class Column:
    """Items from top to bottom between two edges."""

    x0: float
    x1: float
    items: list[Item]
    # Notes beside the text: they are read where they stand, not after the page.
    margin: bool = False


@dataclass(slots=True)
class _Run:
    """Neighbouring spans on one baseline, as wide as they go without a gap."""

    x0: float
    x1: float
    base: float
    size: float
    mono: bool


def _runs(spans: list[Span]) -> list[_Run]:
    out: list[_Run] = []
    for s in sorted((s for s in spans if s.text.strip()), key=lambda s: (round(s.base), s.x0)):
        last = out[-1] if out else None
        if last and abs(last.base - s.base) < 2 and -2 < s.x0 - last.x1 < 0.9 * s.size:
            last.x1 = max(last.x1, s.x1)
            last.mono = last.mono and s.mono
        else:
            out.append(_Run(left(s), s.x1, s.base, s.size, s.mono))
    return out


def _gutter_at(runs: list[_Run], a: float, b: float, lo: float, hi: float) -> bool:
    """Whether prose is set in columns on both sides of the empty strip from a to b."""
    west = [r for r in runs if r.x1 <= a + 2]
    east = [r for r in runs if r.x0 >= b - 2]
    if len(west) < 5 or len(east) < 5:
        return False
    starts = Counter(round(r.x0 / 2) for r in east)
    aligned = sum(n for v, n in starts.items() if abs(v - starts.most_common(1)[0][0]) <= 1)
    full_west = sum(1 for r in west if r.x1 > a - 0.12 * (a - lo)) / len(west)
    full_east = sum(1 for r in east if r.x1 - r.x0 > 0.55 * min(hi - b, 260)) / len(east)
    tall = min(max(r.base for r in west), max(r.base for r in east)) - max(
        min(r.base for r in west), min(r.base for r in east)
    )
    return aligned >= 0.4 * len(east) and full_west > 0.35 and full_east > 0.35 and tall > 40


def _full(widths: list[float]) -> int:
    """How many lines are about as wide as the widest."""
    return sum(1 for width in widths if width > 0.9 * max(widths))


def _as_elsewhere(runs: list[_Run], strips: list[tuple[float, float]]) -> list[float]:
    """The middles of the strips that the book's other pages have, where prose stands beside them on this page too.

    A page of formulas or programs, or one with a title and a caption over its columns, does not show them by itself.
    """
    found = []
    for a, b in strips:
        middle = (a + b) / 2
        west, east = [r for r in runs if r.x1 <= b], [r for r in runs if r.x0 >= a]
        across = sum(1 for r in runs if r.x0 < middle < r.x1)
        prose = [_full([r.x1 - r.x0 for r in west if r.x1 > a - 3]), _full([r.x1 - r.x0 for r in east if r.x0 < b + 3])]
        # Lines over both columns end those above them, so that a few do no harm beside two columns of prose.
        few = 0.3 if min(prose) >= 5 else 0.12
        if min(len(west), len(east)) >= 5 and max(prose) >= 5 and across <= few * len(runs):
            found.append(middle)
    return found


def gutters(spans: list[Span], seen: Survey, page: int) -> list[float]:
    """The middles of the empty strips between a page's columns; none on a page set in one."""
    runs = [r for r in _runs(spans) if not r.mono]
    return _own_gutters(runs, seen) or _as_elsewhere(runs, seen.strips.get((page - 1) % 2, []))


def _own_gutters(runs: list[_Run], seen: Survey) -> list[float]:
    """The strips that the page's own lines leave empty."""
    if len(runs) < 12:
        return []
    ordered = sorted(r.x0 for r in runs)
    lo, hi = ordered[len(ordered) // 50], sorted(r.x1 for r in runs)[-1 - len(runs) // 50]
    width = hi - lo
    if width < 18 * seen.body:
        return []
    found = []
    step = 1.5
    cover = [sum(1 for r in runs if r.x0 < lo + i * step < r.x1) for i in range(int(width / step))]
    busy = max(cover)
    i = 0
    while i < len(cover):
        if cover[i] > 0.12 * busy or not 0.18 * width < i * step < 0.82 * width:
            i += 1
            continue
        k = i
        while k + 1 < len(cover) and cover[k + 1] <= 0.12 * busy:
            k += 1
        a, b = lo + i * step, lo + k * step
        crossing = [r for r in runs if r.x0 < (a + b) / 2 < r.x1]
        clear = [r for r in runs if r not in crossing]
        if b - a >= 0.5 * seen.body and _gutter_at(clear, a, b, lo, hi):
            found.append((a + b) / 2)
        i = k + 1
    # The numbers of a list of references are no column of their own.
    edges = [lo, *found, hi]
    while len(edges) > 2 and (
        thin := next((k for k in range(1, len(edges)) if edges[k] - edges[k - 1] < 0.17 * width), None)
    ):
        del edges[thin if thin < len(edges) - 1 else thin - 1]
    return edges[1:-1]


def _small_print(sizes: Counter[float], text: float) -> float:
    """The size up to which letters are small beside `text`. Sizes a hair apart are one type, and stay together."""
    edge = 0.78 * text
    below = max((size for size in sizes if size <= edge), default=0.0)
    return max((size for size in sizes if edge < size <= 1.02 * below), default=edge)


def lines_between(spans: list[Span], cuts: list[float], seen: Survey) -> list[Line]:
    """The printed lines, cut at the gutters; small raised and lowered letters join the line they touch."""
    tall = [s for s in spans if is_big(s)]
    spans = [s for s in spans if not is_big(s)]
    # A formula's letters may be set larger than the text around them: its raised letters are small beside those.
    signs = Counter({s.size: 0 for s in spans})
    for s in spans:
        signs[s.size] += len(s.text) if s.math else 0
    limit = max(seen.body, signs.most_common(1)[0][0] if signs and signs.most_common(1)[0][1] > 2 else 0)
    small_text, small_sign = _small_print(signs, seen.body), _small_print(signs, limit)

    def is_small(s: Span) -> bool:
        return bool(s.text.strip()) and s.size <= (small_sign if s.math else small_text)

    big = sorted((s for s in spans if not is_small(s)), key=lambda s: (s.base, s.x0))
    small = [s for s in spans if is_small(s)]
    lines: list[Line] = []
    for s in big:
        for line in reversed(lines[-12:]):
            if abs(line.base - s.base) <= 0.26 * min(s.size, seen.body * 1.4) and not _apart(line, s, cuts):
                line.spans.append(s)
                break
        else:
            lines.append(Line(s.base, [s]))
    lines = [line for line in lines if any(s.text.strip() for s in line.spans)]
    # A small letter belongs to the line whose middle is nearest, when one stands beside it.
    loose: list[Span] = []
    for s in sorted(small, key=lambda s: s.x0):
        middle = (s.y0 + s.y1) / 2
        best = min(
            (li for li in lines if not _apart(li, s, cuts) and _beside(li, s)),
            key=lambda li: abs(li.base - 0.3 * seen.body - middle),
            default=None,
        )
        if best is not None and abs(best.base - 0.3 * seen.body - middle) < 0.95 * seen.body:
            best.spans.append(s)
        else:
            loose.append(s)
    for s in sorted(loose, key=lambda s: (s.base, s.x0)):
        for line in reversed(lines[-20:]):
            if line.spans[0].size <= small_text and abs(line.base - s.base) < 2.6 and not _apart(line, s, cuts):
                line.spans.append(s)
                break
        else:
            lines.append(Line(s.base, [s]))
    for line in lines:
        line.settle()
    _hang_signs(tall, lines, cuts, seen)
    return [line.settle() for line in lines]


def _hang_signs(tall: list[Span], lines: list[Line], cuts: list[float], seen: Survey) -> None:
    """Tall brackets and sums hang from the line whose middle they share, not from the height the file names."""
    for s in tall:
        middle = (s.y0 + s.y1) / 2
        near = [
            li
            for li in lines
            if not _apart(li, s, cuts) and li.x0 - 3 * seen.body < s.x1 and s.x0 < li.x1 + 3 * seen.body
        ]
        best = min(near, key=lambda li: abs(li.base - 0.3 * li.size - middle), default=None)
        if best is not None and abs(best.base - 0.3 * best.size - middle) < max(0.8 * seen.body, (s.y1 - s.y0) / 2):
            best.spans.append(s)
        else:
            lines.append(Line(s.base, [s]))


def _beside(line: Line, s: Span) -> bool:
    near = 1.2 * s.size + 3
    return any(o.x0 - near < s.x1 and s.x0 < o.x1 + near and (o.size > s.size or o.raised) for o in line.spans)


def _apart(line: Line, s: Span, cuts: list[float]) -> bool:
    """Whether a gutter runs between a line and a span with nothing printed across it."""
    x0, x1 = min(o.x0 for o in line.spans), max(o.x1 for o in line.spans)
    if not any((x1 <= g + 1 and s.x0 >= g - 1) or (s.x1 <= g + 1 and x0 >= g - 1) for g in cuts):
        return False
    # A line over both columns may have the space between two of its words just there.
    ink = [o for o in line.spans if o.text.strip()] or line.spans
    return max(s.x0 - max(o.x1 for o in ink), min(o.x0 for o in ink) - s.x1) > 0.7 * s.size


def side_of(box: Box, cuts: list[float]) -> int | None:
    """The column a box stands in, or None when it reaches across a gutter."""
    for g in cuts:
        if box[0] < g - 4 and box[2] > g + 4:
            return None
    return sum(1 for g in cuts if (box[0] + box[2]) / 2 > g)


def edges_of(items: list[Item], fallback: tuple[float, float]) -> tuple[float, float]:
    """The edges the lines of a column keep to."""
    lines = [i.line for i in items if i.line is not None]
    if len(lines) < 4:
        return fallback
    ends = sorted(line.x1 for line in lines)
    starts = Counter(
        round(line.x0) for line in lines if line.x1 > ends[-1] - 0.25 * (ends[-1] - min(li.x0 for li in lines))
    )
    x0 = min((x for x, n in starts.items() if n >= max(2, 0.18 * len(lines))), default=min(line.x0 for line in lines))
    return (min(float(x0), fallback[0]) if abs(x0 - fallback[0]) < 40 else float(x0), ends[-1])


def _margins(items: list[Item], text: tuple[float, float], seen: Survey) -> tuple[list[Column], list[Item]]:
    """Set apart the lines that stand wholly beside the text, note by note."""
    aside = [
        i
        for i in items
        if i.line is not None and (i.box[2] < text[0] + 1 or i.box[0] > text[1] - 1) and len(i.line.text) > 1
    ]
    if not aside or len(aside) > 0.6 * len(items):
        return [], items
    notes: list[Column] = []
    for left_side in (True, False):
        above: Item | None = None
        for i in (i for i in aside if (i.box[2] < text[0] + 1) == left_side):
            if above is not None and i.box[1] - above.box[3] < 0.6 * seen.pitch:
                note = notes[-1]
                note.items.append(i)
                note.x0, note.x1 = min(note.x0, i.box[0]), max(note.x1, i.box[2])
            else:
                notes.append(Column(i.box[0], i.box[2], [i], margin=True))
            above = i
    return notes, [i for i in items if i not in aside]


def reading_order(items: list[Item], cuts: list[float], page: int, seen: Survey) -> list[Column]:
    """The page's items by column: what reaches across the gutters ends the columns above it."""
    whole = seen.edges.get((page - 1) % 2, (72.0, 540.0))
    if not cuts:
        notes, ordered = _margins(sorted(items, key=lambda i: (i.box[1], i.box[0])), whole, seen)
        x0, x1 = edges_of(ordered, whole)
        return [Column(min(x0, whole[0]) if x0 - whole[0] < 60 else x0, max(x1, whole[1]), ordered), *notes]
    out: list[Column] = []
    band: list[list[Item]] = [[] for _ in range(len(cuts) + 1)]
    limits = [min((i.box[0] for i in items), default=0), *cuts, max((i.box[2] for i in items), default=0)]

    def close() -> None:
        for k, held in enumerate(band):
            if held:
                x0, x1 = edges_of(held, (limits[k], limits[k + 1]))
                out.append(Column(x0, x1, held))
        band[:] = [[] for _ in range(len(cuts) + 1)]

    across: list[Item] = []

    def close_across() -> None:
        if across:
            out.append(Column(limits[0], limits[-1], list(across)))
            across.clear()

    for item in sorted(items, key=lambda i: (i.box[1], i.box[0])):
        side = side_of(item.box, cuts)
        if side is None:
            close()
            across.append(item)
        else:
            close_across()
            band[side].append(item)
    close()
    close_across()
    return out
