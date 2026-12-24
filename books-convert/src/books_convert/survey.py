"""What holds for the whole book: its body type, code fonts, running heads and the numbers printed on its pages."""

import re
from collections import Counter, defaultdict
from collections.abc import Iterable
from dataclasses import dataclass, field

import pymupdf

from books_convert.letters import key, plain
from books_convert.model import Box, Span

# Pages looked at for the type sizes; the running heads need them all.
SAMPLE = 160
_ROMAN = re.compile(r"[ivxlc]{1,7}", re.IGNORECASE)


@dataclass(slots=True)
class Survey:
    """The measures the later steps compare with."""

    body: float = 10.0
    font: str = ""
    pitch: float = 12.0
    mono_fonts: set[str] = field(default_factory=set)
    # The heights of the running heads and page numbers of each page, counted from 0.
    heads: dict[int, set[int]] = field(default_factory=dict)
    # Printed page number minus the page's place in the file, where the book prints numbers.
    offset: int | None = None
    # Level rules that stand at one place of many pages: left end, height and right end.
    rules: list[tuple[float, float, float]] = field(default_factory=list)
    # Where the lines of a one-column page begin and end, for even and odd pages.
    edges: dict[int, tuple[float, float]] = field(default_factory=dict)
    # The empty strips between the columns that most pages are set in, for even and odd pages.
    strips: dict[int, list[tuple[float, float]]] = field(default_factory=dict)
    pages: int = 0
    letters: int = 0


def sampled(total: int) -> list[int]:
    """The pages looked at of a book of `total`, spread over all of it."""
    if total <= SAMPLE:
        return list(range(total))
    step = total / SAMPLE
    return sorted({int(i * step) for i in range(SAMPLE)})


def _mono_fonts(widths: dict[str, dict[str, set[float]]]) -> set[str]:
    """Fonts in which a narrow and a wide letter take the same room."""
    out = set()
    for font, letters in widths.items():
        narrow = [w for c in "il.,:;|'!1" for w in letters.get(c, ())]
        wide = [w for c in "mwMW@%" for w in letters.get(c, ())]
        if narrow and wide and max(wide) - min(narrow) < 0.03 * max(wide):
            out.add(font)
    return out


def _strips(rows: list[tuple[float, float]], least: float) -> list[tuple[float, float]]:
    """Where hardly a line runs, with many on both sides; at least so wide."""
    lo, hi = min(a for a, _ in rows), max(b for _, b in rows)
    few, many = 0.06 * len(rows), 0.25 * len(rows)
    out: list[tuple[float, float]] = []
    for x in range(int(lo + 0.18 * (hi - lo)), int(lo + 0.82 * (hi - lo))):
        west, east = sum(1 for _, b in rows if b <= x + 1), sum(1 for a, _ in rows if a >= x)
        if min(west, east) < many or len(rows) - west - east > few:
            continue
        if out and out[-1][1] == x:
            out[-1] = (out[-1][0], x + 1.0)
        else:
            out.append((float(x), x + 1.0))
    return [(a, b) for a, b in out if b - a >= least]


def _measure(doc: pymupdf.Document, seen: Survey) -> None:
    sizes: Counter[tuple[float, str]] = Counter()
    widths: dict[str, dict[str, set[float]]] = defaultdict(lambda: defaultdict(set))
    gaps: Counter[tuple[float, float]] = Counter()
    ends: list[tuple[int, float, float, float]] = []
    for i in sampled(len(doc)):
        for block in doc[i].get_text("rawdict", flags=pymupdf.TEXT_MEDIABOX_CLIP)["blocks"]:
            above: tuple[float, float] | None = None
            for line in block.get("lines", []):
                spans = [s for s in line["spans"] if s["chars"]]
                if not spans or line["dir"][0] < 0.99:
                    continue
                for s in spans:
                    sizes[round(s["size"], 1), s["font"]] += sum(not c["c"].isspace() for c in s["chars"])
                    for a, b in zip(s["chars"], s["chars"][1:], strict=False):
                        if a["c"] in "il.,:;|'!1mwMW@%":
                            widths[s["font"]][a["c"]].add(
                                round((b["origin"][0] - a["origin"][0]) / max(s["size"], 1), 3)
                            )
                here = (spans[0]["origin"][1], round(spans[0]["size"], 1))
                ends.append((i % 2, here[1], line["bbox"][0], line["bbox"][2]))
                if above and above[1] == here[1] and 0 < here[0] - above[0] < 4 * here[1]:
                    gaps[here[1], round(here[0] - above[0], 1)] += 1
                above = here
    seen.mono_fonts = _mono_fonts(widths)
    by_size: Counter[float] = Counter()
    for (size, font), n in sizes.items():
        if font not in seen.mono_fonts:
            by_size[size] += n
    if not by_size:
        by_size.update({size: n for (size, _), n in sizes.items()})
    if not by_size:
        return
    seen.letters = sum(by_size.values())
    seen.body = by_size.most_common(1)[0][0]
    seen.font = max(((n, f) for (s, f), n in sizes.items() if s == seen.body), default=(0, ""))[1]
    leading = [(n, gap) for (size, gap), n in gaps.items() if size == seen.body and gap > 0.9 * size]
    seen.pitch = max(leading)[1] if leading else 1.2 * seen.body
    for side in (0, 1):
        rows = [(x0, x1) for odd, size, x0, x1 in ends if odd == side and size == seen.body]
        if rows:
            lefts, rights = Counter(round(a) for a, _ in rows), sorted(b for _, b in rows)
            # A page of several columns has several such edges: the leftmost is the page's.
            seen.edges[side] = (
                float(min(x for x, n in lefts.items() if n >= 0.4 * lefts.most_common(1)[0][1])),
                rights[int(0.97 * (len(rights) - 1))],
            )
            seen.strips[side] = _strips(rows, 0.5 * seen.body)


def _edge_lines(page: pymupdf.Page) -> Iterable[tuple[float, str]]:
    """The words that stand in the top and bottom sixth of a page, by the height of their baseline."""
    height = page.rect.height
    found: list[tuple[float, float, str]] = []
    for block in page.get_text("dict", flags=pymupdf.TEXT_MEDIABOX_CLIP)["blocks"]:
        for line in block.get("lines", []):
            y = line["spans"][0]["origin"][1] if line["spans"] else 0
            if line["dir"][0] > 0.99 and (y < height / 6 or y > height * 5 / 6):
                found.append((y, line["bbox"][0], "".join(s["text"] for s in line["spans"])))
    row: list[tuple[float, float, str]] = []
    for part in [*sorted(found), (1e9, 0.0, "")]:
        # Fonts of a row may stand on slightly different heights.
        if row and part[0] - row[0][0] > 2.5:
            yield row[0][0], plain(" ".join(t for _, _, t in sorted(row, key=lambda r: r[1]))).strip()
            row = []
        row.append(part)


def numbers_in(text: str) -> list[int]:
    """What may be the page number in a running head: a number at one of its ends."""
    ends = (re.match(r"^(\d{1,4})(?![\d.])", text), re.search(r"(?<![\d.])(\d{1,4})$", text))
    return [int(m[1]) for m in ends if m]


def _phrase(text: str) -> str:
    return re.sub(r"\d+", "", key(text))


def _running_heads(doc: pymupdf.Document, seen: Survey) -> None:
    """Find the lines at the top and foot of each page that belong to the page: they carry its number or repeat."""
    pages = [sorted((y, text) for y, text in _edge_lines(page) if text) for page in doc]
    votes = Counter(n - i for i, rows in enumerate(pages) for _, text in rows for n in numbers_in(text))
    if votes and votes.most_common(1)[0][1] >= max(3, 0.3 * len(doc)):
        seen.offset = votes.most_common(1)[0][0]
    # Where each phrase stands, on how many pages: a head keeps its height from page to page.
    places = Counter((_phrase(text), round(y / 3) + d) for rows in pages for y, text in rows for d in (-1, 0, 1))

    def times(y: float, text: str) -> int:
        return places[_phrase(text), round(y / 3)]

    def is_head(y: float, text: str, need: float, middle: float) -> bool:
        phrase = _phrase(text)
        if phrase and times(y, text) >= need and not _ROMAN.fullmatch(text):
            return True
        # A number alone: at the foot of a chapter's first page it may stand where no other page has one.
        lone = max(3, 0.005 * len(doc)) if text.isdigit() and y > middle else 0.2 * len(doc)
        return not phrase and len(text) < 8 and times(y, text) >= lone

    def is_number(i: int, text: str) -> bool:
        if seen.offset is not None and i + seen.offset in numbers_in(text):
            return True
        return _ROMAN.fullmatch(text) is not None and (seen.offset is None or i + seen.offset < 1)

    few, many = 0.02 * len(doc), 0.25 * len(doc)
    for i, (page, rows) in enumerate(zip(doc, pages, strict=True)):
        middle = page.rect.height / 2
        for side in ([r for r in rows if r[0] < middle], [r for r in reversed(rows) if r[0] > middle]):
            numbered = False
            for n, (y, text) in enumerate(side[:5]):
                # Under a first line that is a head only the number, or one that most pages share, can be another. The
                # foot of a chapter's first page may hold a notice of several lines, the same in every chapter.
                notice = y > middle and len(text) > 24
                number = not numbered and is_number(i, text) and (n == 0 or len(text) < 8)
                need = max(3, few) if n == 0 else max(4, few if notice else many)
                if not number and not is_head(y, text, need, middle):
                    break
                numbered = numbered or number
                seen.heads.setdefault(i, set()).add(round(y))


def _page_rules(doc: pymupdf.Document, seen: Survey) -> None:
    """Find the level rules that belong to the page, as one under the running head. A table that stands at one place of
    every page has more of them a row further on."""
    pages = sampled(len(doc))
    places: Counter[tuple[int, int, int]] = Counter()
    for i in pages:
        height = doc[i].rect.height
        boxes = [box for kind, box, *_ in doc[i].get_bboxlog() if kind in ("fill-path", "stroke-path")]
        level = [b for b in boxes if b[3] - b[1] < 3 and b[2] - b[0] > 5 * seen.body]
        outer = [b for b in level if not height / 6 < b[1] < height * 5 / 6]
        places.update({(round(b[0]), round((b[1] + b[3]) / 2), round(b[2])) for b in outer})
    common = [place for place, n in places.items() if n >= max(5, 0.2 * len(pages))]
    seen.rules = [
        (left, y, right)
        for left, y, right in common
        if not any(4 < abs(y - o) < 4 * seen.pitch and left < r and x < right for x, o, r in common)
    ]


def survey(doc: pymupdf.Document) -> Survey:
    """Read the book once for its measures."""
    seen = Survey(pages=len(doc))
    _measure(doc, seen)
    _running_heads(doc, seen)
    _page_rules(doc, seen)
    return seen


def is_furniture(seen: Survey, span: Span, page: int) -> bool:
    """Whether a run of text belongs to the page (its head, its number) and not to the book."""
    heads = seen.heads.get(page)
    return heads is not None and any(round(span.base) + d in heads for d in (-3, -2, -1, 0, 1))


def is_page_rule(seen: Survey, box: Box) -> bool:
    """Whether a level rule belongs to the page and not to a table on it."""
    middle = (box[1] + box[3]) / 2
    return any(
        abs(box[0] - left) < 3 and abs(middle - y) < 2 and abs(box[2] - right) < 3 for left, y, right in seen.rules
    )
