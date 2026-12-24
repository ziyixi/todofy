"""Draws a book's pictures and writes the files the reader loads."""

import io
import json
import re
from collections import Counter
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path

import pymupdf
from PIL import Image

from books_convert.book import Converted, Picture
from books_convert.model import is_cjk
from books_convert.styles import strip
from books_convert.upright import turn

_COVER = (480, 640)
_WIDEST = 1800
_WEBP_EDGE = 16383
# How many pixels a whole page is wide, however small its paper.
_ACROSS = 1240
# Words that show a language, each common in one of them only.
_TONGUES = {
    "en": "the and of that with which this",
    "de": "und der nicht das ist werden auch",
    "fr": "les des est une dans que pour",
    "es": "los las que del una por para",
    "it": "che della gli sono non per nel",
    "pt": "não uma dos são para com mais",
    "nl": "het een van niet zijn wordt ook",
}
_TRADITIONAL = set("這們來時會說國學對過還沒為麼應關點現問個東兩實種經見長書話門開號車電體")
_SIMPLIFIED = set("这们来时会说国学对过还没为么应关点现问个东两实种经见长书话门开号车电体")
# Titles that programs put in a file on their own.
_NO_TITLE = re.compile(
    r"^(untitled|microsoft word|document\d*|无标题|main|book|slide 1)\b|\.(docx?|pdf|tex|dvi|indd|qxd)$|^\W*$",
    re.IGNORECASE,
)
# Headings that open a part of a book, not the book.
_INNER = re.compile(
    r"^((chapter|part|section|appendix|lecture|unit)\s+(\d+|[a-z]|[ivxlc]+|one|two|three|four|five|six|seven)\b|"
    r"\d{1,2}(\.\d+)*\.?\s+\S|[ivxlc]+\.\s|第.{1,6}[章节節回卷部篇讲講课課]|"
    r"((table of )?contents|preface|foreword|introduction|abstract|目\s*[录錄次]|前\s*言|序\s*言?)$)",
    re.IGNORECASE,
)
_NO_AUTHOR = re.compile(r"^(user|admin(istrator)?|owner|author|unknown|root|作者|佚名)$|^\S*[:@\\]\S*$", re.IGNORECASE)


@dataclass(slots=True)
class File:
    """One file of a converted book."""

    path: str
    kind: str
    body: bytes


def _webp(pix: pymupdf.Pixmap, quality: int, *, method: int = 4) -> bytes:
    image = Image.frombytes("RGB" if pix.n >= 3 else "L", (pix.width, pix.height), pix.samples)
    out = io.BytesIO()
    image.save(out, "WEBP", quality=quality, method=method)
    return out.getvalue()


def _crop(doc: pymupdf.Document, picture: Picture) -> bytes:
    """A figure or a formula, drawn sharp enough for a phone's screen."""
    page = doc[picture.page - 1]
    box = pymupdf.Rect(picture.box) & page.rect
    if box.is_empty or box.width < 1 or box.height < 1:
        box = pymupdf.Rect(0, 0, 2, 2)
    # A crop's fractional ends round outwards. Leave one pixel for that rounding.
    zoom = min(max(3.0, _ACROSS / max(page.rect.width, 1)), _WIDEST / box.width, (_WEBP_EDGE - 1) / box.height)
    return _webp(page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), clip=box, alpha=False), 82)


def _page(doc: pymupdf.Document, index: int) -> bytes:
    """A whole page as it was printed, to look at beside the text."""
    page = doc[index]
    zoom = min(_ACROSS / max(page.rect.width, 1), 3 * _ACROSS / max(page.rect.height, 1))
    return _webp(page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False), 60, method=2)


def _cover(doc: pymupdf.Document) -> tuple[bytes, tuple[int, int]]:
    page = doc[0]
    zoom = min(_COVER[0] / max(page.rect.width, 1), _COVER[1] / max(page.rect.height, 1))
    pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
    return _webp(pix, 80), (pix.width, pix.height)


def language(text: str) -> str:
    """The language of a text by its script and its commonest words; empty when they do not tell."""
    letters = [c for c in text if c.isalpha()]
    if not letters:
        return ""
    if sum(1 for c in letters if "\u3040" <= c <= "\u30ff") > 0.05 * len(letters):
        return "ja"
    if sum(1 for c in letters if "\uac00" <= c <= "\ud7a3") > 0.2 * len(letters):
        return "ko"
    if sum(map(is_cjk, letters)) > 0.2 * len(letters):
        old, new = sum(1 for c in letters if c in _TRADITIONAL), sum(1 for c in letters if c in _SIMPLIFIED)
        return "zh-Hant" if old > new else "zh-Hans"
    words = Counter(re.findall(r"[^\W\d_]+", text.lower()))
    score = {tongue: sum(words[w] for w in common.split()) for tongue, common in _TONGUES.items()}
    best = max(score, key=lambda k: score[k])
    return best if score[best] > 0.02 * sum(words.values()) else ""


def author_of(book: Converted) -> str:
    """Who wrote the book, as the file says; empty for what a program or a print shop left there."""
    return "" if _NO_AUTHOR.search(book.author) else book.author[:200]


def title_of(book: Converted) -> str:
    """The file's own title, or else the largest heading of its first pages that is not a chapter's.

    Empty when neither says one: the shelf then keeps the name of the file.
    """
    if book.title and not _NO_TITLE.search(book.title):
        return book.title[:200]
    heads = [(b.size, strip(b.html).strip()) for b in book.blocks if b.kind == "h" and b.page <= 3]
    first = [(size, text) for size, text in heads if text and not _INNER.search(text)]
    return max(first, key=lambda head: head[0])[1][:200] if first else ""


def _front(book: Converted, tongue: str, title: str) -> str:
    """What to call the pages before the first heading. A book without any heading is one chapter of its own name."""
    if len(book.written.chapters) == 1:
        return title
    first = next((entry for entry in book.written.contents if entry[5] <= 0), None)
    return first[1] if first else "卷首" if tongue.startswith("zh") else "Front matter"


def manifest(book: Converted, pages: int, cover: tuple[int, int]) -> dict[str, object]:
    """What the reader needs before it opens a chapter: the names are short because the shelf loads it whole."""
    sample = " ".join(words for _, _, _, words in book.written.search[:: max(1, len(book.written.search) // 400)])
    tongue, title = language(sample), title_of(book)
    front = _front(book, tongue, title)
    chapters = [
        {
            "f": f"c{k:03d}.json",
            "t": c.title or front,
            "p": c.page,
            "p1": c.page_end,
            "n": c.letters,
            "s": c.start,
            "b": c.first,
        }
        for k, c in enumerate(book.written.chapters)
    ]
    return {
        "title": title,
        "author": author_of(book),
        "lang": tongue,
        # A page's number in the file less this is the number printed on it.
        "offset": 1 - book.seen.offset if book.seen.offset is not None else 0,
        "chapters": chapters,
        "toc": [list(entry) for entry in book.written.contents],
        "n": sum(c.letters for c in book.written.chapters),
        "pages": pages,
        "cover": list(cover),
    }


def _json(value: object) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


def files(
    path: Path, book: Converted, progress: Callable[[int, int], None] = lambda _done, _all: None
) -> Iterator[File]:
    """Every file of a converted book. `book.json` comes last: a book that has it is whole."""
    doc = pymupdf.open(path)
    for index, angle in book.turned.items():
        turn(doc[index], angle)
    total, done = len(book.pictures) + len(doc), 0
    for k, chapter in enumerate(book.written.chapters):
        yield File(f"c{k:03d}.json", "application/json", _json(chapter.rows))
    yield File("find.json", "application/json", _json([list(row) for row in book.written.search]))
    for picture in book.pictures:
        yield File(f"f/{picture.name}", "image/webp", _crop(doc, picture))
        done += 1
        progress(done, total)
    for index in range(len(doc)):
        yield File(f"p/{index + 1}.webp", "image/webp", _page(doc, index))
        done += 1
        progress(done, total)
    cover, size = _cover(doc)
    yield File("cover.webp", "image/webp", cover)
    yield File("book.json", "application/json", _json(manifest(book, len(doc), size)))
