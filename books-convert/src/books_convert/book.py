"""Converts a whole file and measures what became of its words."""

import re
import unicodedata
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

import pymupdf

from books_convert.flow import Outline, Tools
from books_convert.letters import plain
from books_convert.model import Block, Box
from books_convert.page import page_blocks
from books_convert.read import read_page
from books_convert.stitch import head_levels, stitch
from books_convert.styles import Joiner
from books_convert.survey import Survey, survey
from books_convert.upright import straighten
from books_convert.write import Written, write


@dataclass(slots=True)
class Picture:
    """A part of a page to be drawn as a picture."""

    name: str
    page: int
    box: Box


@dataclass(slots=True)
class Converted:
    """A converted book, before its pictures are drawn."""

    seen: Survey
    written: Written
    pictures: list[Picture]
    blocks: list[Block]
    words: int = 0
    lost: Counter[str] = field(default_factory=Counter)
    lost_pages: list[int] = field(default_factory=list)
    title: str = ""
    author: str = ""
    turned: dict[int, int] = field(default_factory=dict)

    @property
    def lost_share(self) -> float:
        """The share of the file's words that the converted book does not hold."""
        return sum(self.lost.values()) / self.words if self.words else 0


def outline_of(doc: pymupdf.Document) -> Outline:
    """The file's own table of contents."""
    out = Outline()
    for level, title, page in doc.get_toc():
        if page > 0 and (text := plain(title).strip()):
            out.entries.setdefault(page, []).append((min(level, 6), text))
    return out


def _tokens(text: str) -> list[str]:
    """The words of a text. Runs of one or two letters are left out: a formula's pieces come out joined differently."""
    return re.findall(r"[\u3400-\u9fff]|[^\W_\u3400-\u9fff]{3,}", unicodedata.normalize("NFKC", text).lower())


def convert(
    path: Path, progress: Callable[[int, int], None] = lambda _done, _all: None, pages: range | None = None
) -> Converted:
    """Read the file page by page and write it as chapters."""
    doc = pymupdf.open(path)
    turned = straighten(doc)
    seen, outline, joiner = survey(doc), outline_of(doc), Joiner()
    outlined = sum(map(len, outline.entries.values())) >= 3
    pictures: list[Picture] = []

    def crop(page: int, box: Box) -> str:
        name = f"p{page}-{len(pictures)}.webp"
        pictures.append(Picture(name, page, box))
        return name

    tools = Tools(seen, outline, joiner, crop)
    chosen = pages or range(len(doc))
    for i in chosen:
        joiner.learn(plain_page(doc[i]))
    blocks: list[Block] = []
    have: dict[int, Counter[str]] = {}
    for n, i in enumerate(chosen):
        page = read_page(doc[i], seen.mono_fonts)
        blocks += page_blocks(page, tools)
        spare = Counter(t for s in page.furniture for t in _tokens(s.text))
        have[page.number] = Counter(t for s in page.spans for t in _tokens(s.text)) - spare
        if n % 10 == 9:
            progress(n + 1, len(chosen))
    book = stitch(blocks, seen, joiner)
    head_levels(book, outlined)
    out = Converted(seen, write(book, seen.body, outline, outlined=outlined), pictures, book, turned=turned)
    _count(out, have, joiner.halves)
    meta = doc.metadata or {}
    out.title = plain(meta.get("title") or "").strip()
    out.author = plain(meta.get("author") or "").strip()
    return out


def plain_page(page: pymupdf.Page) -> str:
    """The page's words line by line, for the count of the book's own spellings."""
    return "\n".join(plain(line) for line in page.get_text().split("\n"))


def _count(out: Converted, have: dict[int, Counter[str]], halves: Counter[str]) -> None:
    """Compare the words of the file with those of the converted book, letter runs only, wherever they stand."""
    found = Counter(t for _, _, _, words in out.written.search for t in _tokens(words))
    asked: Counter[str] = Counter()
    for tokens in have.values():
        asked += tokens
    out.words = sum(asked.values())
    # A word that a line's end cut in two is whole in the book: its halves are missing there without being lost.
    out.lost = asked - found - halves
    out.lost_pages = [
        p for p, tokens in have.items() if sum((tokens & out.lost).values()) > max(12, 0.25 * sum(tokens.values()))
    ]
