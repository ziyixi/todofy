"""Turns the lines of a column into headings, paragraphs, lists, code, captions, formulas and footnotes."""

import re
from collections.abc import Callable
from dataclasses import dataclass, field

from books_convert.code import code_lines, is_code
from books_convert.columns import Column, Item
from books_convert.letters import key, name_key
from books_convert.model import Block, Box, Line, is_cjk
from books_convert.shapes import is_caption
from books_convert.styles import Joiner, escape, rich, strip
from books_convert.survey import Survey

BULLETS = "•◦▪‣▸▶►●○■□◾◼➢➤✓✔∙⁃"
_DASH = re.compile(r"^[–—\-*·]\s+\S")
MARK = re.compile(r"^(\(?(?:\d{1,3}|[a-zA-Z]|[ivx]{1,5})[.)]|\[\d{1,3}\])\s*(?=[^\s\d.])")
_WORDS = re.compile(r"\b[^\W\d_]{3,}\b")
# A footnote opens with its raised number or sign.
_FOOT = re.compile(r"^(?:<a [^>]*>)?<sup>(?:<i>|<a [^>]*>)*[\d*∗†‡§¶a-z]{1,3}(?:</i>|</a>)*</sup>(?:</a>)?\s*(?=\S)")
_FOOT_NUMBER = re.compile(r"^(\d{1,3})(\.?)\s+(?=\S)")
# The bold words that close a loop or a branch of a printed algorithm.
_CLOSES = re.compile(r"end (if|for|while|loop|repeat|function|procedure)", re.IGNORECASE)
_END = re.compile(r"[.!?:;。！？：；…][\"'”’）)\]]*$")
_CONTENTS_TITLE = re.compile(r"(?:table of )?contents|目\s*[录錄次]", re.IGNORECASE)
_PAGED = re.compile(r"[\s.·…]+([ivxlcIVXLC]{1,6}|\d{1,4})\s*$")


_ROMAN = {"i": 1, "v": 5, "x": 10}


def _ordinals(mark: str) -> set[int]:
    """Which place in a list a letter stands for: `c` is the third, `v` the fifth or the twenty-second."""
    bare = mark.strip("().[]").lower()
    out = {ord(bare) - ord("a") + 1} if len(bare) == 1 else set()
    if bare and all(c in _ROMAN for c in bare):
        worth = [_ROMAN[c] for c in bare]
        out.add(sum(-a if a < b else a for a, b in zip(worth, [*worth[1:], 0], strict=True)))
    return out


@dataclass(slots=True)
class Outline:
    """The book's own table of contents, by page: level, title and whether it was found on the page."""

    entries: dict[int, list[tuple[int, str]]] = field(default_factory=dict)
    # Which level a type style stands for, learned from the headings the outline names.
    styles: dict[tuple[float, bool], dict[int, int]] = field(default_factory=dict)
    # Every title as `names` compares it, gathered at its first call.
    titles: set[str] = field(default_factory=set)

    def names(self, title: str) -> bool:
        """Whether the outline holds the title, with its number or without."""
        if not self.titles:
            for _, entry in (e for page in self.entries.values() for e in page):
                self.titles |= {key(entry), name_key(entry)} - {""}
        return key(title) in self.titles or name_key(title) in self.titles

    def level_of(self, size: float, bold: bool) -> int | None:
        """The level most headings of this style have."""
        seen = self.styles.get((size, bold))
        return max(seen, key=lambda k: seen[k]) if seen else None


@dataclass(slots=True)
class Tools:
    """What building blocks needs besides the lines."""

    seen: Survey
    outline: Outline
    joiner: Joiner
    crop: Callable[[int, Box], str]


def _bold_style(line: Line) -> tuple[float, bool]:
    return line.size, line.share("bold") > 0.6


class Flow:
    """One page's blocks, made line by line."""

    def __init__(self, tools: Tools, page: int) -> None:
        self.t = tools
        self.seen = tools.seen
        self.page = page
        self.out: list[Block] = []
        self.left = list(tools.outline.entries.get(page, []))
        self.last: Line | None = None
        self.text_x = 0.0
        self.item_x = 0.0
        self.col = Column(0, 0, [])
        self.foot_y = 0.0

    # -- columns ---------------------------------------------------------------------------------------------------

    def column(self, col: Column) -> None:
        """Add a column's blocks."""
        if col.margin:
            self._note(col)
            return
        self.col, self.last = col, None
        self.foot_y = self._foot_of(col)
        first = len(self.out)
        k = 0
        items = col.items
        while k < len(items):
            item = items[k]
            if item.line is None:
                if isinstance(item.thing, Block):
                    self.out.append(item.thing)
                self.last = None
                k += 1
                continue
            k += self._line(items, k, item.line)
        if first < len(self.out):
            self.out[first].top = True

    def _foot_of(self, col: Column) -> float:
        """Where the small type at the foot of a column begins; below the page when there is none."""
        foot = float("inf")
        for item in reversed(col.items):
            if item.line is None or item.line.size > 0.92 * self.seen.body:
                break
            foot = item.line.y0
        return foot if col.items and foot > col.items[0].box[1] + 1 else float("inf")

    def _note(self, col: Column) -> None:
        """A note in the margin goes in front of the block it stands beside, as one paragraph or caption."""
        lines = [i.line for i in col.items if i.line is not None]
        text = ""
        for li in lines:
            text = self.t.joiner.join(text, rich(li, self.seen, bold=is_caption(lines[0].text)))
        kind = "cap" if is_caption(lines[0].text) else "side"
        note = Block(kind, self.page, lines[0].y0, html=text, size=lines[0].size, bottom=lines[-1].y1)
        beside = next((k for k, b in enumerate(self.out) if b.bottom > note.y + 0.4 * self.seen.pitch), len(self.out))
        self.out.insert(beside, note)

    def _following(self, items: list[Item], k: int, test: Callable[[Line, Line], bool]) -> list[Line]:
        """The run of lines from k on for which `test(line, the one above)` holds."""
        run = [items[k].line]
        for item in items[k + 1 :]:
            if item.line is None or run[-1] is None or not test(item.line, run[-1]):
                break
            run.append(item.line)
        return [li for li in run if li is not None]

    def _line(self, items: list[Item], k: int, line: Line) -> int:
        """Place the line at k, with those that belong to it; returns how many lines were used."""
        if used := self._drop_cap(items, k, line):
            return used
        if used := self._heading(items, k, line):
            return used
        if is_code(line) and self._is_program(items, k, line):
            run = self._following(
                items, k, lambda li, up: is_code(li) and 0 < li.base - up.base < 3.2 * max(li.size, 6) * 1.2
            )
            self._add(
                Block("code", self.page, line.y0, code=code_lines(run), bottom=run[-1].y1, x=line.x0 - self.col.x0)
            )
            self.last = None
            return len(run)
        self._prose(line)
        return 1

    def _add(self, block: Block) -> None:
        self.out.append(block)

    # -- headings --------------------------------------------------------------------------------------------------

    def _drop_cap(self, items: list[Item], k: int, line: Line) -> int:
        """A big first letter goes back in front of its word."""
        if line.size < 1.9 * self.seen.body or len(line.text) > 2 or not line.text.isalpha() or k + 1 >= len(items):
            return 0
        after = items[k + 1].line
        if after is None or after.size > 1.3 * self.seen.body:
            return 0
        after.spans[0].text = line.text + after.spans[0].text.lstrip()
        after.spans[0].edges = []
        after.spans[0].x0 = self.col.x0
        after.settle()
        return 1

    def _heading(self, items: list[Item], k: int, line: Line) -> int:
        """A line the outline names, or one whose type stands out like a heading's."""
        style = _bold_style(line)
        run = self._following(
            items,
            k,
            lambda li, up: (
                abs(li.size - line.size) < 0.3
                and li.base - up.base < 1.9 * line.size
                and _bold_style(li)[1] == style[1]
            ),
        )
        for n in range(min(4, len(run)), 0, -1):
            text = self._title(run[:n])
            hit = self._entry(text)
            if hit is not None and (n == 1 or line.size > self.seen.body * 1.05 or style[1]) and not is_code(line):
                self.left.remove(hit)
                self.t.outline.styles.setdefault(style, {}).setdefault(hit[0], 0)
                self.t.outline.styles[style][hit[0]] += 1
                self._put_heading(text, hit[0], line, run[n - 1])
                return n
        if not self._stands_out(line, items, k):
            return 0
        known = self.t.outline.level_of(*style)
        text = self._title(run)
        if len(text) > 180 or len(run) > 4:
            return 0
        self._put_heading(text, known or 0, line, run[-1])
        return len(run)

    def _title(self, lines: list[Line]) -> str:
        out = ""
        for li in lines:
            out = self.t.joiner.join(out, escape(li.text))
        return re.sub(r"\s+", " ", strip(out)).strip()

    def _entry(self, text: str) -> tuple[int, str] | None:
        bare = key(text)
        short = name_key(text)
        if not bare:
            return None
        for entry in self.left:
            title = key(entry[1])
            if title and (title in (bare, short) or (short and name_key(entry[1]) in (bare, short))):
                return entry
        return None

    def _stands_out(self, line: Line, items: list[Item], k: int) -> bool:
        if (
            line.share("math") > 0.3
            or line.share("mono") > 0.5
            or (not _WORDS.search(line.text) and not any(is_cjk(c) for c in line.text))
        ):
            return False
        if (is_caption(line.text) and line.size < 1.15 * self.seen.body) or _CLOSES.fullmatch(line.text):
            return False
        if line.size >= 1.14 * self.seen.body and len(line.text) < 160:
            return True
        above = items[k - 1].line if k else None
        after = items[k + 1].line if k + 1 < len(items) else None
        gap = line.base - above.base if above else 99
        bold = line.share("bold") > 0.95 and line.size >= 0.95 * self.seen.body
        room = self.col.x1 - self.col.x0
        centred = (
            line.x0 > self.col.x0 + self.seen.body
            and abs((line.x0 - self.col.x0) - (self.col.x1 - line.x1)) < 1.5 * self.seen.body
        )
        short = (line.x1 < self.col.x0 + 0.86 * room or centred) and len(line.text) < 90
        alone = after is None or after.share("bold") < 0.6 or after.base - line.base > 1.5 * self.seen.pitch
        if not (bold and short and alone and gap > 1.2 * self.seen.pitch) or line.text[0] in BULLETS:
            return False
        placed = line.x0 - self.col.x0 < 3 * self.seen.body or centred
        return placed and not _END.search(line.text.rstrip(":"))

    def _put_heading(self, text: str, level: int, line: Line, last: Line) -> None:
        size = line.size + (0.01 if line.share("bold") > 0.6 else 0)
        self._add(Block("h", self.page, line.y0, html=escape(text), level=level, size=size, bottom=last.y1))
        self.last = None

    # -- code -----------------------------------------------------------------------------------------

    def _is_program(self, items: list[Item], k: int, line: Line) -> bool:
        """A line of code inside a sentence is not a program: the prose around it touches it at normal distance."""
        prev = self.out[-1] if self.out else None
        if prev is None or self.last is None or prev.kind not in ("p", "li"):
            return True
        gap = line.base - self.last.base
        flows = gap < 1.12 * self.seen.pitch and self.last.x1 > self.col.x1 - 4 * self.seen.body
        after = items[k + 1].line if k + 1 < len(items) else None
        ends = (
            after is None
            or not is_code(after)
            or after.base - line.base > 1.4 * self.seen.pitch
            or line.share("mono") < 1
        )
        return not (flows and ends)

    # -- prose -----------------------------------------------------------------------------------------------------

    def _prose(self, line: Line) -> None:
        seen, prev = self.seen, self.out[-1] if self.out else None
        text = rich(line, seen)
        if not text:
            return
        gap = line.base - self.last.base if self.last else 99.0
        scale = max(line.size, 0.7 * seen.body) / seen.body
        tight = 0 < gap < 1.42 * seen.pitch * max(scale, 0.8)
        if prev and prev.kind == "cap" and tight and abs(line.size - prev.size) < 0.4:
            self._extend(prev, line, text)
            return
        if is_caption(line.text) and (line.size < 0.97 * seen.body or line.share("bold") > 0.08 or not tight):
            self._start("cap", line, text)
            return
        if foot := _FOOT.match(text) if line.size < 0.97 * seen.body else None:
            self._start("foot", line, text[foot.end() :].strip())
            self.out[-1].mark = strip(foot[0]).strip()
            return
        if line.y0 >= self.foot_y - 1 and (number := _FOOT_NUMBER.match(line.text)):
            self._start("foot", line, after_mark(text, number[1] + number[2]))
            self.out[-1].mark = number[1]
            return
        if mark := self._mark(line, prev, tight=tight):
            self._item(line, text, mark)
            return
        if (
            prev
            and prev.kind in ("p", "li", "more", "foot")
            and tight
            and abs(line.size - prev.size) < 1.1
            and self._goes_on(prev, line)
        ):
            self._extend(prev, line, text)
            return
        item = (
            next((b for b in reversed(self.out[-3:]) if b.kind == "li"), None)
            if prev and prev.kind in ("li", "more")
            else None
        )
        beside = item is not None and abs(line.x0 - self.item_x) < 0.5 * seen.body and 0 < gap < 2.6 * seen.pitch
        self.text_x = line.x0
        # A further paragraph of a list's item stands under the item's text.
        self._start("more" if beside else "p", line, text)

    def _goes_on(self, prev: Block, line: Line) -> bool:
        """Whether a line continues the paragraph above it: same edge, or back at the margin after a first line."""
        assert self.last is not None
        em = self.seen.body
        room = self.col.x1 - self.last.x1
        ended = room > 0.22 * (self.col.x1 - self.col.x0) and bool(_END.search(self.last.text))
        shift = line.x0 - self.text_x
        # A bracket at a line's start may hang into the margin.
        if abs(shift) < (0.9 if line.text[0] in "（「『《“【(" else 0.45) * em:
            return not ended or prev.kind == "li"
        if shift < 0:
            # The first line was indented and the text returns to its margin.
            first = prev.kind == "p" and self.text_x == self.last.x0 and shift > -4 * em
            if (
                prev.kind == "li"
                and self.last.y0 == prev.y
                and room < 1.6 * em
                and abs(line.x0 - self.col.x0) < 0.4 * em
            ):
                first = shift > -5 * em  # a bullet that opens an ordinary paragraph
            if first:
                self.text_x = line.x0
            return first and not ended
        # Centred lines and hanging indents of a list's or a reference's second line.
        hanging = prev.kind in ("li", "foot") or (
            self.last.x0 == self.text_x
            and shift < 3.2 * em
            and room < 0.06 * (self.col.x1 - self.col.x0)
            and not _END.search(self.last.text)
        )
        if hanging and shift < 4 * em:
            self.text_x = line.x0
            if prev.kind == "li":
                self.item_x = line.x0
            return True
        return False

    def _start(self, kind: str, line: Line, text: str) -> None:
        self._add(
            Block(
                kind,
                self.page,
                line.y0,
                html=text,
                x=line.x0 - self.col.x0,
                right=self.col.x1 - line.x1,
                size=line.size,
                bottom=line.y1,
            )
        )
        self.last = line

    def _extend(self, block: Block, line: Line, text: str) -> None:
        block.html = self.t.joiner.join(block.html, text)
        block.right, block.bottom = self.col.x1 - line.x1, line.y1
        self.last = line

    def _mark(self, line: Line, prev: Block | None, *, tight: bool) -> str:
        """The bullet or number that opens a list's item."""
        text = line.text
        if text[0] in BULLETS:
            return "•"
        inset = line.x0 > self.col.x0 + 0.6 * self.seen.body
        in_list = prev is not None and prev.kind == "li"
        full = self.last is not None and self.col.x1 - self.last.x1 < 2.5 * self.seen.body
        if (
            prev is not None
            and prev.kind in ("p", "li", "more")
            and tight
            and full
            and line.x0 > self.text_x - 2
            and text[0] not in BULLETS
        ):
            # The line above runs to the edge and this one stands under its text: a number here belongs to the sentence.
            return ""
        if _DASH.match(text) and (inset or in_list or not tight):
            return "•"
        m = MARK.match(text)
        if not m or len(text) <= len(m[0]):
            return ""
        first = next((s for s in line.spans if s.text.strip()), None)
        apart = first is not None and first.text.strip() == m[1] and len(line.spans) > 1
        number = m[1].strip("().[]").isdigit()
        if not number and not self._comes_next(m[1]):
            return ""
        if (
            (number or inset or in_list)
            and (inset or in_list or apart)
            and (not tight or in_list or apart or (prev is not None and bool(_END.search(strip(prev.html)))))
        ):
            return m[1]
        return ""

    def _comes_next(self, mark: str) -> bool:
        """Whether a letter goes on with a list of letters or opens one; the initial of a name does neither."""
        earlier = [b.mark for b in self.out if b.kind == "li" and b.mark]
        if not earlier or 1 in _ordinals(mark):
            return True
        return any(n + 1 in _ordinals(mark) for m in earlier if not m.strip("().[]").isdigit() for n in _ordinals(m))

    def _item(self, line: Line, text: str, mark: str) -> None:
        body = after_mark(text, mark)
        self._start("li", line, body)
        block = self.out[-1]
        block.mark = "" if mark == "•" else mark
        # The item's own text begins behind the mark; its next lines stand there or at the mark.
        ink = [s for s in line.spans if s.text.strip()]
        self.text_x = ink[1].x0 if len(ink) > 1 and len(ink[0].text.strip()) <= len(mark) + 1 else line.x0
        self.item_x = self.text_x


def after_mark(text: str, mark: str) -> str:
    """The item's HTML without its mark, wherever the tags stand."""
    rest, skip = "", len(mark)
    inside = False
    for i, c in enumerate(text):
        if c == "<":
            inside = True
        if inside:
            rest += c
            inside = c != ">"
            continue
        if skip:
            skip -= 0 if c == " " else 1
            continue
        rest += text[i:].lstrip()
        break
    return re.sub(r"<(b|i|code|sup)></\1>\s*", "", rest).strip()


def _folio(label: str) -> tuple[int, int]:
    """Roman pages precede numbered pages, including when the numbering starts over at one."""
    if label.isdigit():
        return 1, int(label)
    roman = {**_ROMAN, "l": 50, "c": 100}
    worth = [roman[letter] for letter in label.lower()]
    return 0, sum(-a if a < b else a for a, b in zip(worth, [*worth[1:], 0], strict=True))


def contents_lines(lines: list[Line], outline: Outline) -> list[Line]:
    """Only a sequence of printed entries belongs to the contents. Keep neighbouring prose."""
    if len(lines) < 5:
        return []
    entries = []
    numbers = []
    for line in lines:
        suffix = _PAGED.search(line.text)
        if not suffix:
            continue
        dots = suffix[0]
        if dots.count(".") >= 4 or dots.count("…") >= 2 or outline.names(line.text[: suffix.start()]):
            entries.append(line)
            numbers.append(_folio(suffix[1]))
    if len(entries) < 0.45 * len(lines) or numbers != sorted(numbers) or len(set(numbers)) < 2:
        return []
    return entries + [line for line in lines if _CONTENTS_TITLE.fullmatch(line.text.strip())]
