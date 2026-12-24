"""Rebuilds the lines of a program from the places its letters stand at."""

import colorsys
import itertools
import re
from collections import Counter

from books_convert.model import Line
from books_convert.styles import escape

_NUMBER = re.compile(r"\s*\d{1,4}\s*")


def _kind(color: int) -> str:
    """The class a letter's colour stands for: comments grey or green, words of the language blue, texts red."""
    r, g, b = (color >> 16 & 255) / 255, (color >> 8 & 255) / 255, (color & 255) / 255
    hue, light, full = colorsys.rgb_to_hls(r, g, b)
    if full < 0.15:
        return "c" if 0.3 < light < 0.75 else ""
    if hue < 0.08 or hue > 0.9:
        return "s"
    if hue < 0.2:
        return "n"
    if hue < 0.53:
        return "c" if hue < 0.45 else "n"
    return "k" if hue < 0.72 else "f"


def advance(lines: list[Line]) -> float:
    """How far one letter of the code stands from the next."""
    steps: Counter[float] = Counter()
    for line in lines:
        for s in line.spans:
            for a, b in zip(s.edges, s.edges[1:], strict=False):
                if b - a > 1:
                    steps[round(b - a, 2)] += 1
    if steps:
        return steps.most_common(1)[0][0]
    wide = [(s.x1 - s.x0) / len(s.text) for li in lines for s in li.spans if s.mono and len(s.text) > 2]
    return sorted(wide)[len(wide) // 2] if wide else 6.0


def _letters(line: Line, origin: float, step: float) -> dict[int, tuple[str, str]]:
    cols: dict[int, tuple[str, str]] = {}
    at: tuple[int, float] | None = None
    for s in line.spans:
        edges = s.edges or [s.x0 + i * (s.x1 - s.x0) / len(s.text) for i in range(len(s.text))]
        for c, x in zip(s.text, edges, strict=True):
            if c == " ":
                continue
            k = max(0, round((x - origin) / step))
            if at and x > at[1]:
                k = at[0] + max(1, round((x - at[1]) / step))
            while k in cols:
                k += 1
            at = (k, x)
            cols[k] = (c, "c" if s.italic else _kind(s.color))
    if not any(k == "c" and c.isalnum() for c, k in cols.values()):
        # Grey brackets are no comment.
        cols = {at: (c, "" if k == "c" else k) for at, (c, k) in cols.items()}
    return cols


def _numbered(lines: list[Line], origin: float) -> bool:
    """Whether the first column only counts a program's lines. Alone or beside other numbers it is output, and stays."""
    firsts = [li.spans[0] for li in lines]
    return (
        len(lines) > 1
        and any(c.isalpha() for line in lines for span in line.spans[1:] for c in span.text)
        and all(_NUMBER.fullmatch(s.text) and s.x0 < origin + 1 for s in firsts)
        and len({s.text.strip() for s in firsts}) == len(firsts)
    )


def _markup(cols: dict[int, tuple[str, str]]) -> str:
    out, kind, held = "", "", ""
    last = -1
    for k in sorted(cols):
        c, cls = cols[k]
        blank = " " * (k - last - 1)
        if cls != kind:
            out += f'<i class="{kind}">{escape(held)}</i>' if kind else escape(held)
            held, kind = "", cls
            out += blank
        else:
            held += blank
        held += c
        last = k
    return out + (f'<i class="{kind}">{escape(held)}</i>' if kind else escape(held))


def code_lines(lines: list[Line]) -> list[str]:
    """The program as marked-up lines, with its own indents and blank lines."""
    step = advance(lines)
    if _numbered(lines, min(li.x0 for li in lines)):
        for li in lines:
            li.spans = li.spans[1:]
        lines = [li.settle() for li in lines if li.spans]
    if not lines:
        return []
    origin = min(li.x0 for li in lines)
    gaps = Counter(round(b.base - a.base, 1) for a, b in itertools.pairwise(lines) if b.base > a.base)
    pitch = min((g for g, n in gaps.items() if n >= 0.2 * sum(gaps.values()) and g > 4), default=1e9)
    out: list[str] = []
    above: Line | None = None
    for li in lines:
        if above is not None:
            out += [""] * min(3, max(0, round((li.base - above.base) / pitch) - 1))
        out.append(_markup(_letters(li, origin, step)))
        above = li
    return out


def is_code(line: Line) -> bool:
    """Whether a whole printed line is set in a code font."""
    return line.share("mono") > 0.82
