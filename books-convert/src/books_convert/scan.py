"""A scanned book: its pages as pictures for a model to read, and what the model read as the blocks of a book.

The model sees one page at a time and nobody checks its words, so nothing it says is trusted: its text keeps four tags
and is escaped otherwise. A page it could not read is shown as it was printed (books/docs/design.md "Scanned books").
"""

import math
import re
import statistics
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, replace
from difflib import SequenceMatcher

import pymupdf
from PIL import Image
from ziyixi_proto.books.convert.v1 import books_convert_service_pb as pb
from ziyixi_proto.books.convert.v1.books_convert_service_pb import PageBlock_Kind as Kind

from books_convert.book import Converted, Picture, outline_of
from books_convert.flow import BULLETS, MARK, Outline, after_mark
from books_convert.letters import key, plain
from books_convert.model import Block, Box, Cell, is_cjk
from books_convert.stitch import head_levels, stitch
from books_convert.styles import Joiner, escape, strip
from books_convert.survey import Survey, numbers_in, sampled
from books_convert.write import write

# A page with fewer letters than this is a picture; the emptiest printed pages of a real text have more.
LETTERS_MIN = 20
# The model looks at a picture in squares of 32 pixels, at most 2,500 of them and none past this side: a larger picture
# would be made smaller, a smaller one would cost less and read worse.
_SQUARE, _SQUARES, _LONGEST = 32, 2500, 2048
# What the shelf takes (its PAGE_PICTURE_BYTES).
_PICTURE_BYTES = 1_500_000
# No letter of a picture has a size: the body type stands for all, and a page is as wide as this many of its letters are
# high, as in most books.
_BODY = 10.0
_ACROSS = 45
# Lines longer than this were cut by the page's edge, shorter ones by the writer.
_CUT_AT = {False: 45, True: 20}
# A page's opening is looked for on the page before by its first letters, and no chance when this many are there.
_OPENING, _NO_CHANCE = 8, 12

_TAG = re.compile(r"(</?(?:b|i|sup|sub)>)")
_NOTE = re.compile(r"^(?:<sup>)?([\d*∗†‡§¶①-⑳]{1,3}|\[\d{1,3}\]|[a-z](?=</sup>))(?:</sup>)?[.)]?\s*(?=\S)")
_NUMBERED = re.compile(r"\s*([(（]\s*[\dA-Z][\dA-Za-z.\-]*\s*[)）])\s*$")
# A heading that only says which chapter it is goes on with the one under it.
_LABEL = re.compile(
    r"^((chapter|part|book|appendix|section)\b.{0,12}|第.{1,6}[章回卷部篇编編]|[\dIVXLC]{1,6}[.、]?)$", re.IGNORECASE
)


def is_scan(doc: pymupdf.Document) -> bool:
    """Whether the file's pages are pictures. Letters that are there but not to be seen, as a scanner's own reading of
    the page leaves them behind its picture, do not count."""

    def seen(page: pymupdf.Page) -> int:
        # Type 3 draws nothing.
        return sum(
            sum(1 for c in run["chars"] if not chr(c[0]).isspace()) for run in page.get_texttrace() if run["type"] != 3
        )

    return statistics.median(seen(doc[i]) for i in sampled(len(doc))) < LETTERS_MIN


def picture(page: pymupdf.Page) -> bytes:
    """A page as a grey JPEG, as large as the model looks at it."""
    width, height = max(page.rect.width, 1), max(page.rect.height, 1)
    zoom = min(_LONGEST / max(width, height), math.sqrt(_SQUARES / (width * height)) * _SQUARE)
    while math.ceil(width * zoom / _SQUARE) * math.ceil(height * zoom / _SQUARE) > _SQUARES:
        zoom *= 0.995
    pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), colorspace=pymupdf.csGRAY, alpha=False)
    drawn = b""
    for quality in (80, 60, 35):
        drawn = pix.tobytes("jpeg", jpg_quality=quality)
        if len(drawn) <= _PICTURE_BYTES:
            break
    return drawn


def markup(text: str) -> str:
    """The model's words as HTML: its four tags where they open and close in turn, all else as it was printed."""
    out, opened = "", list[str]()
    for piece in _TAG.split(text):
        name = piece.strip("</>")
        if not _TAG.fullmatch(piece):
            out += escape("\n".join(plain(line) for line in piece.split("\n")))
        elif piece[1] != "/":
            opened.append(name)
            out += piece
        elif name in opened:
            while (last := opened.pop()) != name:
                out += f"</{last}>"
            out += piece
    return out + "".join(f"</{name}>" for name in reversed(opened))


def _settled(page: pymupdf.Page, box: Box) -> Box:
    """The box with each side moved out to the next clear strip of the page, where there is one near: the model says
    only about where a picture ends, and must not cut it."""
    zoom = 500 / max(page.rect.width, 1)
    pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), colorspace=pymupdf.csGRAY, alpha=False)
    drawn = Image.frombytes("L", (pix.width, pix.height), pix.samples)
    # Old paper is no white: ink is what is clearly darker than the lighter part of the page.
    paper = sorted(drawn.resize((40, 40)).tobytes())[1200]
    dark = drawn.point(lambda v: 255 if v < paper - 40 else 0)
    reach, sides = round(0.05 * pix.height), [round(v * zoom) for v in box]
    x0, y0, x1, y1 = (min(max(v, 0), top) for v, top in zip(sides, (pix.width, pix.height) * 2, strict=True))

    def ink(area: tuple[int, int, int, int], across: bool) -> list[int]:
        """The share of dark, of 255, in each row or column of an area."""
        size = (1, area[3] - area[1]) if across else (area[2] - area[0], 1)
        return list(dark.crop(area).resize(size, Image.Resampling.BOX).tobytes()) if min(size) > 0 else []

    def steps(strip_of: list[int]) -> int:
        """How far out the first three clear lines begin."""
        clear = (k for k in range(len(strip_of) - 2) if max(strip_of[k : k + 3]) < 3)
        return next(clear, 0)

    if x1 - x0 < 2 or y1 - y0 < 2:
        return box
    up = steps(ink((x0, max(0, y0 - reach), x1, y0), across=True)[::-1])
    down = steps(ink((x0, y1, x1, min(pix.height, y1 + reach)), across=True))
    y0, y1 = y0 - up, y1 + down
    out_left = steps(ink((max(0, x0 - reach), y0, x0, y1), across=False)[::-1])
    out_right = steps(ink((x1, y0, min(pix.width, x1 + reach), y1), across=False))
    # A pixel more on each side, for what the rounding took.
    return (
        (x0 - out_left - 1) / zoom,
        (y0 - 1) / zoom,
        (x1 + out_right + 1) / zoom,
        (y1 + 1) / zoom,
    )


@dataclass(slots=True)
class _Pages:
    """Makes the blocks of one page after another."""

    doc: pymupdf.Document
    joiner: Joiner
    pictures: list[Picture]

    def crop(self, kind: str, number: int, box: Box, words: str = "") -> Block:
        """A part of the page as it was printed."""
        name = f"p{number}-{len(self.pictures)}.webp"
        self.pictures.append(Picture(name, number, box))
        width = (box[2] - box[0]) / max(self.doc[number - 1].rect.width, 1) * _ACROSS * _BODY
        height = width * (box[3] - box[1]) / max(box[2] - box[0], 1)
        return Block(kind, number, box[1], image=name, width=width, height=height, words=words)

    def whole(self, number: int) -> Block:
        """A page nobody could read."""
        return self.crop("fig", number, tuple(self.doc[number - 1].rect))

    def _area(self, number: int, said: pb.PageBlock) -> Box | None:
        """Where the model says a piece stands, in the page's own measure."""
        if len(said.box) != 4:
            return None
        page = self.doc[number - 1]
        left, top, right, bottom = (min(max(v, 0), 1000) / 1000 for v in said.box)
        if right - left < 0.01 or bottom - top < 0.004:
            return None
        width, height = page.rect.width, page.rect.height
        return _settled(page, (left * width, top * height, right * width, bottom * height))

    def _lines(self, text: str) -> str:
        """A paragraph; its line breaks stay where the writer made them, not the page's edge."""
        lines = [line.strip() for line in text.split("\n") if line.strip()]
        if len(lines) > 1:
            size = statistics.median(len(strip(line)) for line in lines[:-1])
            if size >= _CUT_AT[any(map(is_cjk, text))]:
                whole = lines[0]
                for line in lines[1:]:
                    whole = self.joiner.join(whole, line)
                return whole
        return "<br>".join(lines)

    def _item(self, block: Block, level: int) -> Block:
        """An entry of a list, by the number or sign it opens with; a paragraph when it has none."""
        words = strip(block.html)
        found = MARK.match(words)
        if words[:1] in BULLETS or re.match(r"[–—\-*·]\s", words):
            block.html = after_mark(block.html, words[0])
        elif found and len(words) > len(found[0]):
            block.mark, block.html = found[1], after_mark(block.html, found[1])
        else:
            return block
        block.kind, block.x = "li", 20.0 * max(1, min(level, 6))
        return block

    def _table(self, number: int, said: pb.PageBlock) -> Block:
        """A table whose rows have the same cells; any other is shown as it was printed."""
        rows = [[markup(cell.strip()) for cell in line.split(" | ")] for line in said.text.split("\n") if line.strip()]
        widths = {len(row) for row in rows}
        if len(rows) > 1 and len(widths) == 1 and widths != {1}:
            cells = [[Cell(cell, head=k == 0) for cell in row] for k, row in enumerate(rows)]
            return Block("table", number, 0, rows=cells)
        area = self._area(number, said)
        if area is not None:
            return self.crop("fig", number, area, plain(strip(said.text.replace("\n", " "))))
        return Block("p", number, 0, html="<br>".join(" ".join(row) for row in rows), x=_BODY, size=_BODY)

    def _formula(self, number: int, said: pb.PageBlock) -> Block:
        words = plain(strip(said.text.replace("\n", " "))).strip()
        area = self._area(number, said)
        if area is None:
            return Block("p", number, 0, html=markup(said.text.replace("\n", " ")), x=_BODY, size=_BODY)
        # The number is printed inside the picture already.
        return self.crop("math", number, area, _NUMBERED.sub("", words))

    def block(self, number: int, said: pb.PageBlock) -> Block | None:
        """One piece of a page; None for what belongs to the page and not to the book."""
        area = self._area(number, said) if said.kind == Kind.PICTURE else None
        html = markup(said.text).strip()
        match said.kind:
            case Kind.PICTURE:
                return area and self.crop("fig", number, area, plain(strip(html).replace("\n", " ")))
            case Kind.TABLE if html:
                return self._table(number, said)
            case Kind.FORMULA if html:
                return self._formula(number, said)
            case Kind.CODE if html:
                lines = markup(said.text.expandtabs(4)).strip("\n").split("\n")
                return Block("code", number, 0, code=[escape(strip(line)) for line in lines])
            case Kind.HEADING if html:
                level = max(1, min(said.level, 6))
                title = re.sub(r"</?b>", "", html.replace("\n", " "))
                return Block("h", number, 0, html=title, size=2 * _BODY - 2 * level)
            case Kind.CAPTION if html:
                return Block("cap", number, 0, html=html.replace("\n", " "))
            case Kind.NOTE if html and (mark := _NOTE.match(html)):
                return Block("foot", number, 0, html=html[mark.end() :].replace("\n", " "), mark=mark[1])
            case Kind.TEXT | Kind.ITEM | Kind.NOTE if html:
                # A paragraph that goes on stands at the margin, any other is indented (stitch.py).
                x = 0.0 if said.continued else _BODY
                block = Block("p", number, 0, html=self._lines(html), x=x, size=_BODY)
                return self._item(block, said.level) if said.kind == Kind.ITEM else block
        return None

    def blocks(self, number: int, said: pb.PageReading) -> list[Block]:
        """A page's pieces in reading order."""
        out: list[Block] = []
        for piece in said.blocks:
            block = self.block(number, piece)
            if block is None:
                continue
            block.y, block.top = len(out), not out
            above = out[-1] if out else None
            if above is not None and above.kind == block.kind == "h" and _LABEL.match(strip(above.html)):
                above.html, above.size = f"{above.html} {block.html}", max(above.size, block.size)
                continue
            if above is not None and above.kind == "foot" and piece.kind == Kind.NOTE and block.kind == "p":
                above.html = self.joiner.join(above.html, block.html)
                continue
            out.append(block)
        return out


def _ranked(blocks: list[Block], outline: Outline) -> bool:
    """Give the headings the ranks the file's own table of contents says, when it names most of what is there."""
    named: list[tuple[Block, int]] = []
    for block in (b for b in blocks if b.kind == "h"):
        words = key(strip(block.html))
        pages = (block.page, block.page - 1, block.page + 1)
        near = [entry for page in pages for entry in outline.entries.get(page, ())]
        level = next((level for level, title in near if (own := key(title)) and (own in words or words in own)), None)
        if level is not None and words:
            named.append((block, level))
    entries = sum(map(len, outline.entries.values()))
    if entries < 3 or len(named) < entries / 2:
        return False
    for block, level in named:
        block.level = level
    return True


def _seen_only(said: pb.PageReading, after: pb.PageReading | None) -> pb.PageReading:
    """The page without what the model wrote on from memory, for it knows many a book by heart: the opening of the next
    page, where this one stops in the middle of a sentence."""
    opening = strip("".join(b.text for b in after.blocks if b.kind == Kind.TEXT)) if after else ""
    if len(opening) < _NO_CHANCE:
        return said
    again = ""
    for n, block in reversed([*enumerate(said.blocks)]):
        if block.kind != Kind.TEXT:
            continue
        at = block.text.rfind(opening[:_OPENING])
        before = block.text[: max(at, 0)].rstrip()
        if before and (before[-1].isalnum() or before[-1] in ",，、"):
            again = strip(block.text[at:] + again)
            alike = SequenceMatcher(None, again, opening[: len(again)], autojunk=False).ratio()
            if len(again) < _NO_CHANCE or alike < 0.8:
                return said
            # A word the page's end cut in two keeps its hyphen.
            cut = before[-1].isascii() and before[-1].isalpha() and len(before) == at
            kept = replace(block, text=before + "-" * cut)
            return replace(said, blocks=[*said.blocks[:n], kept, *(b for b in said.blocks[n:] if b.kind != Kind.TEXT)])
        again = block.text + again
    return said


def convert_scan(
    doc: pymupdf.Document,
    reading: Callable[[int], pb.PageReading | None],
    progress: Callable[[int, int], None] = lambda _done, _all: None,
) -> Converted:
    """Write the book that `reading` says page by page, counted from 1; None for a page nobody could read."""
    seen, joiner = Survey(body=_BODY, pages=len(doc)), Joiner()
    pages = _Pages(doc, joiner, [])
    blocks: list[Block] = []
    votes: Counter[int] = Counter()
    after = reading(1)
    for number in range(1, len(doc) + 1):
        said, after = after, reading(number + 1) if number < len(doc) else None
        if said is None:
            blocks.append(pages.whole(number))
        else:
            said = _seen_only(said, after)
            joiner.learn("\n".join(strip(b.text) for b in said.blocks))
            blocks += pages.blocks(number, said)
            running = [plain(strip(b.text)).strip() for b in said.blocks if b.kind == Kind.RUNNING]
            votes.update({n - (number - 1) for text in running for n in numbers_in(text)})
        progress(number, len(doc))
    if votes and votes.most_common(1)[0][1] >= max(3, 0.3 * len(doc)):
        seen.offset = votes.most_common(1)[0][0]
    outlined = _ranked(blocks, outline_of(doc))
    book = stitch(blocks, seen, joiner)
    head_levels(book, outlined)
    out = Converted(seen, write(book, seen.body, outlined=outlined), pages.pictures, book)
    meta = doc.metadata or {}
    out.title, out.author = plain(meta.get("title") or "").strip(), plain(meta.get("author") or "").strip()
    return out
