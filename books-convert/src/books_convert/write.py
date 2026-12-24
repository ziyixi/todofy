"""Writes blocks as the rows of HTML the reader lays out, and gathers the chapters, contents and search rows."""

import re
from collections import defaultdict
from dataclasses import dataclass, field

from books_convert.contents import Entry, contents
from books_convert.flow import Outline
from books_convert.model import Block, Cell
from books_convert.styles import escape, strip

# What stands before the first heading and is shorter than this, a title page's words, opens the first chapter.
SHORT = 400
# A chapter longer than this many letters is cut at its next heading, so that the reader lays it out quickly.
LONG = 60_000
_ROMAN = {"i": 1, "v": 5, "x": 10, "l": 50, "c": 100}


@dataclass(slots=True)
class Chapter:
    """Consecutive rows of the book that the reader loads at once."""

    title: str
    page: int
    rows: list[str] = field(default_factory=list)
    page_end: int = 0
    start: int = 0
    letters: int = 0
    # The number of its first block: blocks are numbered over the whole book.
    first: int = 0


@dataclass(slots=True)
class Written:
    """The book as the reader takes it."""

    chapters: list[Chapter] = field(default_factory=list)
    contents: list[Entry] = field(default_factory=list)
    search: list[tuple[int, str, int, str]] = field(default_factory=list)


def _attrs(b: Block) -> str:
    return f' id="{b.ident}" data-p="{b.page}"'


def _image(b: Block, body: float) -> str:
    """A picture sized in the book's own letters, so that it grows with the type the reader picks."""
    alt = escape(strip(b.caption) or b.words[:200]).replace('"', "&quot;")
    size = f'width="{round(b.width * 4)}" height="{round(b.height * 4)}" style="--w:{b.width / body:.1f}em"'
    return f'<img src="f/{b.image}" {size} alt="{alt}" loading="lazy">'


def _cell(c: Cell) -> str:
    tag = "th" if c.head else "td"
    at = (f' colspan="{c.cols}"' if c.cols > 1 else "") + (f' rowspan="{c.rows}"' if c.rows > 1 else "")
    text = re.sub(r"^<b>([^<]*)</b>$", r"\1", c.html) if c.head else c.html
    mark = f'<a class="pg" data-p="{c.page}"></a>' if c.page else ""
    return f"<{tag}{at}>{mark}{text}</{tag}>"


def _row(b: Block, body: float) -> str:
    """One block as one element."""
    caption = f"<figcaption>{b.caption}</figcaption>" if b.caption else ""
    match b.kind:
        case "h":
            return f"<h{b.level}{_attrs(b)}>{b.html}</h{b.level}>"
        case "p" | "more":
            return f"<p{_attrs(b)}>{b.html}</p>"
        case "side":
            return f"<aside{_attrs(b)}>{b.html}</aside>"
        case "cap":
            return f'<p class="cap"{_attrs(b)}>{b.html}</p>'
        case "code":
            return f"<pre{_attrs(b)}><code>" + "\n".join(b.code) + "</code></pre>"
        case "table":
            rows = "\n".join("<tr>" + "".join(_cell(c) for c in row) + "</tr>" for row in b.rows)
            return f'<figure class="tb"{_attrs(b)}>{caption}<div class="tw"><table>{rows}</table></div></figure>'
        case "math":
            number = f"<figcaption>{escape(b.mark)}</figcaption>" if b.mark else ""
            return f'<figure class="eqi"{_attrs(b)}>{_image(b, body)}{number}</figure>'
        case "fig":
            return f"<figure{_attrs(b)}>{_image(b, body)}{caption}</figure>"
        case "foot":
            return f'<p class="fn"{_attrs(b)} data-n="{b.mark}"><sup>{b.mark}</sup> {b.html}</p>'
        case _:
            raise ValueError(b.kind)


def _count_of(mark: str, *, roman: bool) -> tuple[str, int]:
    """A list mark as HTML counts it: the kind of numbering and the number."""
    bare = mark.strip("().[]")
    if bare.isdigit():
        return "1", int(bare)
    if roman:
        values = [_ROMAN[c] for c in bare.lower()]
        total = sum(-v if k + 1 < len(values) and values[k + 1] > v else v for k, v in enumerate(values))
        return "i" if bare.islower() else "I", total
    return "a" if bare.islower() else "A", ord(bare.lower()[0]) - 96


def _list(items: list[Block]) -> str:
    """A run of list items as nested lists, by how far each stands from the margin."""
    out, stack = "", list[tuple[float, str]]()
    bare = [b.mark.strip("().[]").lower() for b in items if b.mark]
    letters = [m for m in bare if not m.isdigit()]
    roman = "i" in letters and "h" not in letters and all(set(m) <= set(_ROMAN) for m in letters)
    for b in items:
        if b.kind == "more":
            out += f"<p{_attrs(b)}>{b.html}</p>"
            continue
        kind, number = _count_of(b.mark, roman=roman) if b.mark else ("", 0)
        tag = f'ol type="{kind}"' if b.mark else "ul"
        while stack and stack[-1][0] > b.x + 4:
            out += f"</li></{stack.pop()[1][:2]}>"
        if stack and abs(stack[-1][0] - b.x) <= 4 and stack[-1][1] == tag:
            out += "</li>"
        else:
            if stack and abs(stack[-1][0] - b.x) <= 4:
                out += f"</li></{stack.pop()[1][:2]}>"
            out += f"<{tag}>"
            stack.append((b.x, tag))
        value = f' value="{number}"' if b.mark else ""
        out += f"<li{value}{_attrs(b)}>{b.html}"
    while stack:
        out += f"</li></{stack.pop()[1][:2]}>"
    return out


def _words(b: Block) -> str:
    text = b.html or b.words
    if b.kind == "code":
        text = "\n".join(b.code)
    if b.kind == "table":
        text = " ".join(c.html for row in b.rows for c in row)
    return re.sub(r"\s+", " ", strip((b.caption + " " if b.caption else "") + text)).strip()


def _links(blocks: list[Block]) -> None:
    """Point links inside the book at the block that stands where they lead."""
    at: dict[int, list[tuple[float, str]]] = defaultdict(list)
    for b in blocks:
        at[b.page].append((b.y, b.ident))

    def to(m: re.Match[str]) -> str:
        page, y = int(m[1]), int(m[2])
        for p in (page, page + 1):
            for top, ident in sorted(at.get(p, [])):
                if p > page or top >= y - 8:
                    return f'href="#{ident}"'
        return f'href="#{at[page][-1][1]}"' if at.get(page) else ""

    def lead(text: str) -> str:
        if '"@' not in text:
            return text
        return re.sub(r"<a >(.*?)</a>", r"\1", re.sub(r'href="@(\d+):(-?\d+)"', to, text))

    for b in blocks:
        b.html, b.caption = lead(b.html), lead(b.caption)
        for c in (c for row in b.rows for c in row):
            c.html = lead(c.html)


def _notes(blocks: list[Block]) -> None:
    """Lead the raised number in the text to its footnote, whatever the file's own link says."""
    for k, note in enumerate(blocks):
        if note.kind != "foot":
            continue
        call = re.compile(
            rf'<a href="[^"]*">(?:<sup>{re.escape(note.mark)}</sup></a>)|<sup>{re.escape(note.mark)}</sup>'
        )
        for b in reversed(blocks[max(0, k - 60) : k]):
            if b.page_end < note.page - 1:
                break
            if b.kind != "foot" and (hit := call.search(b.html)):
                b.html = (
                    f'{b.html[: hit.start()]}<sup><a href="#{note.ident}">{note.mark}</a></sup>{b.html[hit.end() :]}'
                )
                break


def _cuts(blocks: list[Block], outlined: bool) -> int:
    """The heading level at which chapters are cut: the highest that gives a few, none of them endless. The parts of a
    book are passed over so, and its chapters taken."""
    levels = [b.level for b in blocks if b.kind == "h"]
    letters = sum(len(strip(b.html)) for b in blocks)
    enough = 1
    for level in (1, 2, 3):
        n = sum(1 for v in levels if v <= level)
        if n >= 3 or (outlined and n >= 2 and level > 1):
            enough = level
            if letters / n <= LONG:
                break
    return enough


def write(blocks: list[Block], body: float, outline: Outline, *, outlined: bool) -> Written:
    """Rows, chapters, contents and search rows of the whole book. `outlined` says that the headings have the ranks of
    the file's own outline."""
    for n, b in enumerate(blocks):
        b.ident = f"b{n}"
    _links(blocks)
    _notes(blocks)
    out, cut = Written(), _cuts(blocks, outlined)
    here = Chapter("", blocks[0].page if blocks else 1)
    out.chapters.append(here)
    places: dict[str, tuple[int, int]] = {}
    at = k = 0
    while k < len(blocks):
        b = blocks[k]
        opens = b.kind == "h" and (b.level <= cut or (b.level <= cut + 1 and here.letters > LONG))
        # A heading right under another opens no chapter of its own: it stays with its parent.
        short = here is out.chapters[0] and not here.title and here.letters < SHORT
        if opens and not short and any(not r.startswith("<h") for r in here.rows):
            here = Chapter(strip(b.html), b.page, start=at, first=k)
            out.chapters.append(here)
        elif b.kind == "p" and here.letters > 2 * LONG:
            # A book without headings is cut all the same; the piece goes by the name of the one before it.
            here = Chapter(here.title, b.page, start=at, first=k)
            out.chapters.append(here)
        if b.kind == "h":
            here.title = here.title or (strip(b.html) if opens else "")
        run = [b]
        if b.kind == "li":
            while k + len(run) < len(blocks) and blocks[k + len(run)].kind in ("li", "more"):
                run.append(blocks[k + len(run)])
        here.rows.append(_list(run) if b.kind == "li" else _row(b, body))
        for one in run:
            words = _words(one)
            places[one.ident] = (len(out.chapters) - 1, at)
            if words:
                out.search.append((len(out.chapters) - 1, one.ident, one.page, words))
            at += len(words)
            here.letters += len(words)
            here.page_end = max(here.page_end, one.page_end)
        k += len(run)
    out.contents = contents(blocks, outline, places)
    return out
