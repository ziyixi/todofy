"""Which rows of a scanned page each of its pieces stands in.

The model reads every word but is often wrong about where a formula stands: it gives the place of the one before. The
pieces of a page follow each other as its rows do, though, and a piece of so many letters takes so much ink. So the rows
are dealt out to all pieces in their order, for the least difference between what was read and what is printed."""

import math
from collections.abc import Sequence
from dataclasses import dataclass
from enum import Enum

# So many letters more than it can have, and a piece is given no more rows.
_TOO_MUCH = 60
# A piece of the page is torn where hardly any paper is between its rows; that weighs as much as so many letters.
_TORN = 10.0
# So does a piece that begins to the side of another one.
_ABREAST = 2.0
# Where the model saw a piece only helps where the letters leave two places.
_SEEN = 2.0
# A picture without rows: how much it should have is not known.
_LOST = 6.0
# A formula with a line at the margin, and a paragraph with one away from it.
_ASIDE = 6.0
# Is more than this share of a page's letters left over, its pieces do not stand under each other.
_ASTRAY = 0.5


class Stand(Enum):
    """Where a row or a kind of piece begins; a row with a word at the margin and more far from it does both."""

    MARGIN = 1
    INSIDE = 2
    ANYWHERE = 3


@dataclass(slots=True, frozen=True)
class Row:
    """A line of a page: how many dark pixels it holds, how it begins, and from where to where it goes."""

    top: int
    low: int
    dark: float
    stand: Stand = Stand.ANYWHERE
    left: int = 0
    right: int = 0


@dataclass(slots=True, frozen=True)
class Piece:
    """What was read: how many letters it has, and the rows the model saw it in; a picture's letters are not known."""

    letters: int
    stand: Stand = Stand.ANYWHERE
    seen: tuple[int, int] | None = None
    picture: bool = False


def _gap(rows: Sequence[Row], at: int) -> float:
    """How much paper is between a line and the one before it; more than enough where they stand side by side."""
    above, row = rows[at - 1], rows[at]
    return math.inf if row.left > above.right else row.top - above.low


def _aside(row: Row, piece: Piece) -> bool:
    """Whether a piece of this kind begins elsewhere than the row does."""
    return Stand.ANYWHERE not in (row.stand, piece.stand) and row.stand is not piece.stand


def _torn(rows: Sequence[Row]) -> list[float]:
    """What it costs to begin a new piece at each row: much where the row above is near."""
    gaps = [_gap(rows, at) for at in range(1, len(rows))]
    near = sorted(gap for gap in gaps if gap < math.inf)
    usual = max(near[len(near) * 2 // 3], 3) if near else 3
    return [0.0, *(_ABREAST if gap == math.inf else _TORN * max(0.0, 1 - gap / usual) for gap in gaps), 0.0]


def _share(row: Row, seen: tuple[int, int]) -> float:
    """How much of a row lies in the rows the model saw."""
    return max(0, min(row.low, seen[1]) - max(row.top, seen[0])) / max(1, row.low - row.top)


def deal(rows: Sequence[Row], pieces: Sequence[Piece], letter: float) -> list[tuple[int, int] | None] | None:
    """The first row of each piece and the one after its last; None for a piece that has no row of its own. None for a
    page whose pieces do not stand under each other. `letter` is how many dark pixels a letter has."""
    ink = [row.dark / letter for row in rows]
    torn = _torn(rows)
    # best[r] is the least cost of having dealt out the first r rows, among the pieces so far.
    best = [0.0]
    for amount in ink:
        best.append(best[-1] + amount)
    steps: list[list[tuple[int, int] | None]] = []
    for piece in pieces:
        inside = [_share(row, piece.seen) if piece.seen else 0.0 for row in rows]
        whole = sum(share * amount for share, amount in zip(inside, ink, strict=True))
        # A piece without rows shares those of its neighbour, as the word before a formula does, or is not there.
        none = _LOST if piece.picture else piece.letters + _ASIDE * (piece.stand is Stand.INSIDE)
        then = [cost + none for cost in best]
        step: list[tuple[int, int] | None] = [None] * len(then)
        for first in range(len(rows)):
            has = seen = aside = 0.0
            start = best[first] + torn[first]
            for after in range(first + 1, len(rows) + 1):
                aside = max(aside, _ASIDE * _aside(rows[after - 1], piece))
                has += ink[after - 1]
                seen += inside[after - 1] * ink[after - 1]
                if not piece.picture and has > 2 * piece.letters + _TOO_MUCH:
                    break
                off = 0.5 * (has - seen) if piece.picture else abs(has - piece.letters) / (1 + piece.letters / 100)
                if piece.seen:
                    off += _SEEN * (1 - seen / whole if whole else 1)
                cost = start + aside + off + torn[after]
                if cost < then[after]:
                    then[after], step[after] = cost, (first, after)
        # A row nobody has: dust, or a rule between two parts.
        for at, amount in enumerate(ink, 1):
            if then[at - 1] + amount < then[at]:
                then[at], step[at] = then[at - 1] + amount, (at - 1, -1)
        best = then
        steps.append(step)
    words = sum(piece.letters for piece in pieces if not piece.picture)
    if best[-1] > _ASTRAY * max(words, 1):
        return None
    out: list[tuple[int, int] | None] = [None] * len(pieces)
    at = len(rows)
    for number in range(len(pieces) - 1, -1, -1):
        while (found := steps[number][at]) is not None and found[1] < 0:
            at = found[0]
        out[number] = found
        if found is not None:
            at = found[0]
    return out
