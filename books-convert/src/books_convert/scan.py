"""A scanned book: its pages as pictures for a model to read, and what the model read as the blocks of a book.

The model sees one page at a time and nobody checks its words, so nothing it says is trusted: its text keeps four tags
and is escaped otherwise. A page it could not read is shown as it was printed (books/docs/design.md "Scanned books").
"""

import math
import re
import statistics
from collections import Counter
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field, replace
from difflib import SequenceMatcher

import pymupdf
from ziyixi_proto.books.convert.v1 import books_convert_service_pb as pb
from ziyixi_proto.books.convert.v1.books_convert_service_pb import PageBlock_Kind as Kind

from books_convert.book import Converted, Picture, outline_of
from books_convert.cut import Ink
from books_convert.flow import BULLETS, MARK, Outline, after_mark
from books_convert.letters import key, plain
from books_convert.model import Block, Box, Cell, is_cjk
from books_convert.place import Piece, Stand, deal
from books_convert.stitch import head_levels, stitch
from books_convert.styles import Joiner, escape, strip
from books_convert.survey import Survey, numbers_in, sampled
from books_convert.write import write

# A page with fewer letters than this is a picture; the emptiest printed pages of a real text have more.
LETTERS_MIN = 20
# Stay within Claude's patch and side limits so the model sees the same pixels as the converter.
_SQUARE, _SQUARES, _LONGEST = 28, 4784, 2576
# What the shelf takes (its PAGE_PICTURE_BYTES).
_PICTURE_BYTES = 1_500_000
# No letter of a picture has a size: the body type stands for all, and a page is as wide as this many of its letters are
# high, as in most books.
_BODY = 10.0
_ACROSS = 45
# Lines longer than this were cut by the page's edge, shorter ones by the writer.
_CUT_AT = {False: 45, True: 20}
# The signs of a formula have so much more ink than the letters of a text.
_HEAVY = 1.15
# A page with so many letters says how much ink one has.
_ENOUGH = 100
# A formula is cut where its rows are if the model's box is off by so many letters more, and by such a share of its own.
_OFF, _OFF_SHARE = 2, 0.1
# The kinds of a piece that begin at the margin, or away from it.
_STANDS = {Kind.TEXT: Stand.MARGIN, Kind.FORMULA: Stand.INSIDE}
# What is shown as it was printed.
_CUT = (Kind.TABLE, Kind.FORMULA, Kind.PICTURE)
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
    while True:
        pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), colorspace=pymupdf.csGRAY, alpha=False)
        for quality in (80, 60, 35):
            drawn = pix.tobytes("jpeg", jpg_quality=quality)
            if len(drawn) <= _PICTURE_BYTES:
                return drawn
        # Fine black-and-white dots can exceed the byte limit even at the lowest quality.
        zoom *= 0.9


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


def _size(said: pb.PageBlock) -> int:
    """About how much is printed for a piece, in letters of the body type: a Chinese character has the ink of three."""
    letters = [c for c in strip(said.text) if not c.isspace() and c not in "(){}|"]
    count = len(letters) + 2 * sum(map(is_cjk, letters))
    return round(count * _HEAVY) if said.kind == Kind.FORMULA else count


def _taken(cut: Box, own: Box | None, dealt: Sequence[Box | None]) -> bool:
    """Whether another piece stands in a part of the page than the one it was cut for, whose rows are its `own`."""

    def held(other: Box | None) -> float:
        """How much of the height of the part another box takes in its columns."""
        if other is None or min(cut[2], other[2]) <= max(cut[0], other[0]):
            return 0
        return max(0.0, min(cut[3], other[3]) - max(cut[1], other[1])) / max(cut[3] - cut[1], 0.01)

    return max((held(other) for other in dealt if other is not own), default=0) > max(0.4, held(own))


@dataclass(slots=True)
class _Pages:
    """Makes the blocks of one page after another."""

    doc: pymupdf.Document
    joiner: Joiner
    pictures: list[Picture]
    _ink: tuple[int, Ink] | None = None
    # How many dark pixels a letter had on the pages so far.
    _letter: list[float] = field(default_factory=list)

    def ink(self, number: int) -> Ink:
        """What is dark on a page; its pieces ask for it one after another."""
        if self._ink is None or self._ink[0] != number:
            self._ink = (number, Ink(self.doc[number - 1]))
        return self._ink[1]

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
        return (left * width, top * height, right * width, bottom * height)

    def _per_letter(self, dark: float, letters: int, *, alone: bool) -> float | None:
        """How many dark pixels a letter has: what this page says if many letters and nothing else are on it, unless it
        is far from those before it, for the model may have left out half of it; else what those say."""
        usual = statistics.median(self._letter) if self._letter else None
        if letters < _ENOUGH or not alone:
            return usual
        own = max(dark / letters, 1)
        self._letter.append(own)
        return own if usual is None or 0.7 < own / usual < 1.4 else usual

    def _dealt(
        self, number: int, said: pb.PageReading, areas: list[Box | None]
    ) -> tuple[list[Box | None], float] | None:
        """Where each piece stands if all of them follow each other down the page, and how many dark pixels a letter
        has; None where they do not."""
        ink = self.ink(number)
        rows, seen = ink.rows(), [area and ink.seen(area) for area in areas]
        sizes = [_size(piece) for piece in said.blocks]
        alone = all(piece.kind != Kind.PICTURE for piece in said.blocks)
        letter = self._per_letter(sum(row.dark for row in rows), sum(sizes), alone=alone)
        if letter is None:
            return None
        pieces = [
            Piece(size, _STANDS.get(piece.kind, Stand.ANYWHERE), spot, piece.kind == Kind.PICTURE)
            for piece, size, spot in zip(said.blocks, sizes, seen, strict=True)
        ]
        dealt = deal(rows, pieces, letter)
        if dealt is None:
            return None
        out: list[Box | None] = []
        for n, spot in enumerate(dealt):
            beside = n > 0 and dealt[n - 1] is None and said.blocks[n - 1].kind == Kind.TEXT
            out.append(spot and ink.between(rows[slice(*spot)], beside=beside))
        return out, letter

    def _cuts(self, number: int, said: pb.PageReading) -> list[Box | None]:
        """What to cut out of a page for each of its pieces; None for one whose words are shown."""
        if not any(piece.kind in _CUT for piece in said.blocks):
            return [None] * len(said.blocks)
        areas = [self._area(number, piece) for piece in said.blocks]
        ink, found = self.ink(number), self._dealt(number, said, areas)
        dealt, letter = found or (None, 1.0)
        out: list[Box | None] = []
        for n, (piece, area) in enumerate(zip(said.blocks, areas, strict=True)):
            cut = None
            own = dealt[n] if dealt else None
            if piece.kind == Kind.FORMULA and area is not None:
                cut, letters = ink.formula(area)
                size = len("".join(strip(piece.text).split()))
                # Where so much more or less is printed than the formula says, the model gave the wrong place.
                if not 0.2 * size <= letters <= 2 * size + 15:
                    cut = None
                elif own:
                    # Its box may hold half a fraction, or a line of the text.
                    off, less = (abs(ink.dark(box) / letter - _size(piece)) for box in (cut, own))
                    cut = own if less + _OFF + _OFF_SHARE * _size(piece) < off else cut
            elif piece.kind in _CUT and area is not None:
                cut = ink.figure(area)
            if piece.kind in _CUT and dealt and (cut is None or _taken(cut, own, dealt)):
                # A formula without rows is shown by its words; a picture has none, and must not vanish.
                cut = own if own or piece.kind == Kind.FORMULA else cut
            out.append(cut)
        return out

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

    def _table(self, number: int, said: pb.PageBlock, area: Box | None) -> Block:
        """A table whose rows have the same cells; any other is shown as it was printed."""
        rows = [[markup(cell.strip()) for cell in line.split(" | ")] for line in said.text.split("\n") if line.strip()]
        widths = {len(row) for row in rows}
        if len(rows) > 1 and len(widths) == 1 and widths != {1}:
            cells = [[Cell(cell, head=k == 0) for cell in row] for k, row in enumerate(rows)]
            return Block("table", number, 0, rows=cells)
        if area is not None:
            return self.crop("fig", number, area, plain(strip(said.text.replace("\n", " "))))
        return Block("p", number, 0, html="<br>".join(" ".join(row) for row in rows), x=_BODY, size=_BODY)

    def _formula(self, number: int, said: pb.PageBlock, area: Box | None) -> Block:
        if area is None:
            return Block("p", number, 0, html=markup(said.text.replace("\n", " ")), x=_BODY, size=_BODY)
        # The number is printed inside the picture already.
        words = plain(strip(said.text.replace("\n", " "))).strip()
        return self.crop("math", number, area, _NUMBERED.sub("", words))

    def block(self, number: int, said: pb.PageBlock, area: Box | None) -> Block | None:
        """One piece of a page, cut out of `area` if it is shown as it was printed; None for what belongs to the page
        and not to the book."""
        html = markup(said.text).strip()
        match said.kind:
            case Kind.PICTURE:
                words = plain(strip(html).replace("\n", " "))
                return area and self.crop("fig", number, area, words)
            case Kind.TABLE if html:
                return self._table(number, said, area)
            case Kind.FORMULA if html:
                return self._formula(number, said, area)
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
        for piece, area in zip(said.blocks, self._cuts(number, said), strict=True):
            block = self.block(number, piece, area)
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
    outline = outline_of(doc)
    outlined = _ranked(blocks, outline)
    book = stitch(blocks, seen, joiner)
    head_levels(book, outlined)
    out = Converted(seen, write(book, seen.body, outline, outlined=outlined), pages.pictures, book)
    meta = doc.metadata or {}
    out.title, out.author = plain(meta.get("title") or "").strip(), plain(meta.get("author") or "").strip()
    return out
