"""Writes styled runs of text as HTML, and joins what the end of a printed line cut."""

import html
import re
from collections import Counter
from collections.abc import Iterable
from dataclasses import replace

from books_convert.model import Line, Span, is_cjk
from books_convert.survey import Survey

_TAG = re.compile(r"<[^>]+>")


def escape(text: str) -> str:
    """Text as HTML shows it."""
    return html.escape(text, quote=False)


def strip(markup: str) -> str:
    """The words of a piece of HTML."""
    return html.unescape(_TAG.sub("", markup))


def _style(s: Span, line: Line, seen: Survey, *, bold: bool) -> tuple[str, ...]:
    out = []
    if s.mono:
        out.append("code")
    if s.bold and bold and not s.mono:
        out.append("b")
    if (s.italic or (s.math and s.text.strip().isalpha() and "mi" in s.font.lower())) and not s.mono:
        out.append("i")
    if s.fraction:
        return (*out, "sup" if s.fraction > 0 else "sub")
    full = max([line.size, *(o.size for o in line.spans if o.math)]) if s.math else line.size
    small = s.size < 0.8 * full
    if s.size < 0.88 * full and s.base < line.base - (0.12 if small else 0.22) * line.size:
        out.append("sup")
    elif small and s.base > line.base + 0.06 * line.size:
        out.append("sub")
    elif s.raised and s.size < 0.9 * seen.body and small:
        out.append("sup")
    return tuple(out)


def _fractions(spans: list[Span]) -> list[Span]:
    """The spans of a line with each fraction's upper half, a stroke and its lower half in turn."""
    if not any(s.fraction for s in spans):
        return spans
    out: list[Span] = []
    done: set[int] = set()
    for s in spans:
        n = abs(s.fraction)
        if not n:
            out.append(s)
        elif n not in done:
            done.add(n)
            over, under = [o for o in spans if o.fraction == n], [o for o in spans if o.fraction == -n]
            if not over or not under:
                out += over or under
                continue
            end = max(o.x1 for o in over)
            stroke = replace(
                over[0],
                x0=end,
                x1=end,
                text="\u2044",
                size=max(o.size for o in spans),
                fraction=0,
                raised=False,
                italic=False,
            )
            stroke.base = min(
                (o.base for o in spans if not o.fraction), default=over[0].base, key=lambda b: abs(b - over[0].base)
            )
            out += [*over, stroke, *under]
    return out


def rich(line: Line, seen: Survey, *, bold: bool = True) -> str:
    """One printed line as HTML."""
    runs: list[tuple[tuple[str, ...], str, str]] = []
    prev: Span | None = None
    for s in _fractions(line.spans):
        text = s.text
        if (
            prev is not None
            and s.x0 - prev.x1 > 0.16 * max(s.size, 6)
            and not prev.text.endswith(" ")
            and not text.startswith(" ")
        ):
            text = " " + text
        style = _style(s, line, seen, bold=bold) if text.strip() else ()
        if runs and (runs[-1][0] == style or not text.strip()) and runs[-1][1] == s.link:
            runs[-1] = (runs[-1][0], runs[-1][1], runs[-1][2] + text)
        else:
            runs.append((style, s.link, text))
        prev = s
    out = ""
    for style, link, text in runs:
        core = escape(text.strip())
        if core:
            for tag in style:
                core = f"<{tag}>{core}</{tag}>"
            if link:
                core = f'<a href="{html.escape(link)}">{core}</a>'
        lead, tail = " " if text[:1] == " " else "", " " if core and text[-1:] == " " else ""
        out += lead + core + tail
    out = re.sub(r"</(code|b|i)>( ?)<\1>", r"\2", out)
    return re.sub(r" +", " ", out).strip()


class Joiner:
    """Knows the book's own words, so that a hyphen at a line's end is dropped or kept as the book itself writes it."""

    def __init__(self) -> None:
        self.whole: Counter[str] = Counter()
        self.dashed: Counter[str] = Counter()
        # The halves of words put together, for the count of what was lost.
        self.halves: Counter[str] = Counter()

    def learn(self, text: str) -> None:
        """Count the words of a page, leaving out those a line's end cut."""
        cut = False
        for line in text.split("\n"):
            words = line.split()
            if cut:
                words = words[1:]
            cut = line.rstrip().endswith("-")
            if cut:
                words = words[:-1]
            for w in words:
                bare = w.strip(".,;:()[]“”\"'’‘?!").lower()
                (self.dashed if "-" in bare else self.whole)[bare] += 1

    def _keeps_dash(self, first: str, second: str) -> bool:
        w1, w2 = re.split(r"[^\w]", first)[-1], re.split(r"[^\w]", second)[0]
        joined, dashed = (w1 + w2).lower(), f"{w1}-{w2}".lower()
        if self.whole[joined] and self.whole[joined] >= self.dashed[dashed]:
            return False
        if (
            self.dashed[dashed]
            or second.startswith(f"{w2}-")
            or w2[:1].isupper()
            or w1[-1:].isdigit()
            or w2[:1].isdigit()
            or len(w1) == 1
        ):
            return True
        return self.whole[w1.lower()] > 1 and self.whole[w2.lower()] > 1 and len(w2) > 3

    def join(self, a: str, b: str) -> str:
        """Two halves of a paragraph as one."""
        if not a or not b:
            return a or b
        ta, tb = strip(a), strip(b)
        if ta and tb and is_cjk(ta[-1]) and is_cjk(tb[0]):
            return a + b
        m, n = re.search(r"([\w-]*\w)-$", ta), re.match(r"(\w[\w-]*)", tb)
        if m and n:
            keep = self._keeps_dash(m[1], n[1])
            if not keep:
                self.halves.update((re.split(r"\W", m[1])[-1].lower(), re.split(r"\W", n[1])[0].lower()))
                a = re.sub(r"-((?:</[a-z]+>)*)$", r"\1", a)
            return _seam(a, b)
        if ta.endswith(("—", "–", "/")) and not ta.endswith(" –"):
            return a + b
        return f"{a} {b}"


def _seam(a: str, b: str) -> str:
    """Put two halves of one word together inside one tag where both carry it."""
    for tag in ("code", "i", "b"):
        if a.endswith(f"</{tag}>") and b.startswith(f"<{tag}>"):
            return a[: -len(tag) - 3] + b[len(tag) + 2 :]
    return a + b


def cell_text(lines: Iterable[Line], seen: Survey, joiner: Joiner) -> str:
    """The lines of a table's cell as one text; a line with its own bullet stays apart."""
    out: list[str] = []
    prev: Line | None = None
    for line in sorted(lines, key=lambda li: (round(li.base), li.x0)):
        text = rich(line, seen)
        apart = prev is not None and (line.base - prev.base > 1.5 * seen.pitch or strip(text)[:1] in "•◦▪–")
        if out and not apart:
            same = prev is not None and abs(prev.base - line.base) < 2
            out[-1] = f"{out[-1]} {text}" if same else joiner.join(out[-1], text)
        else:
            out.append(text)
        prev = line
    return "<br>".join(out)
