"""Reads one page of a PDF: its text with styles, its drawings, pictures and links."""

import re
from dataclasses import dataclass, field
from typing import Any

import pymupdf

from books_convert.glyphs import Ink, join_accents, measure_big, name_tall_signs
from books_convert.letters import letter_shapes, plain
from books_convert.model import Box, Span

_MONO = re.compile(
    r"mono|courier|consol|menlo|typewriter|cmtt|cmitt|lmtt|inconsolata|codepro|code-|lucidacon|andale|(^|\+)tt|hack-|nimbusmonl|txtt|zi4",
    re.IGNORECASE,
)
_MATH = re.compile(
    r"(^|\+)(cm(mi|sy|ex|bsy|mib)|ms[ab]m|eu[fsr]m|lmmath|stix.*math|cambriamath|xitsmath|rsfs|mt(mi|sy|ex)|txmi|txsy|pxmi|pxsy|dsrom|bbm|esint|stmary|wasy|latinmodernmath|libertinusmath|newtxm|ntxm|ntxsy|ntxex|mathpi|symbolmt$)",
    re.IGNORECASE,
)
_BOLD = re.compile(r"bold|black|heavy|semib|demi|medi(?!um)|cmbx|cmssbx|(^|\+)sfbx|-bd|\.b($|[.+])", re.IGNORECASE)
_ITALIC = re.compile(r"ital|obli|slant|cmti|cmsl|cmbxti|(^|\+)sfti|-it", re.IGNORECASE)
_BREAK = re.compile(r"\(continue[ds] (on next|from previous) page\)")
_FLAGS = pymupdf.TEXT_PRESERVE_WHITESPACE | pymupdf.TEXT_PRESERVE_LIGATURES | pymupdf.TEXT_MEDIABOX_CLIP
# A page with more drawing steps than this is a chart of many points: only their boxes are read.
MANY_PATHS = 4000


@dataclass(slots=True)
class Drawing:
    """A filled or stroked shape: its box, its fill as grey from 0 to 1 (None without one), and if it is a plain box."""

    box: Box
    fill: float | None
    tinted: bool
    plain: bool


@dataclass(slots=True)
class Page:
    """Everything the later steps need of a page."""

    number: int
    width: float
    height: float
    spans: list[Span]
    drawings: list[Drawing]
    pictures: list[Box]
    ink: Ink
    furniture: list[Span] = field(default_factory=list)


def _span(raw: dict[str, Any], mono_fonts: set[str], upright: bool) -> Span | None:
    chars = raw["chars"]
    text = "".join(c["c"] for c in chars)
    if not text:
        return None
    x0, y0, x1, y1 = raw["bbox"]
    font, flags = raw["font"], raw["flags"]
    mono = font in mono_fonts or bool(flags & 8) or bool(_MONO.search(font))
    math = bool(_MATH.search(font))
    if math:
        text = letter_shapes(text, font)
    span = Span(
        x0,
        y0,
        x1,
        y1,
        # A blank that the reader of the file put in front keeps the baseline of the letter before it.
        base=next((c["origin"][1] for c in chars if c["c"].strip()), raw["origin"][1]),
        font=font,
        size=round(raw["size"], 1),
        color=raw["color"],
        text=plain(text),
        bold=bool(flags & 16) or bool(_BOLD.search(font)),
        italic=bool(flags & 2) or bool(_ITALIC.search(font)),
        mono=mono and not math,
        math=math,
        raised=bool(flags & 1),
        upright=upright,
    )
    if span.mono and len(span.text) == len(chars):
        span.edges = [c["origin"][0] for c in chars]
    return span if span.text else None


def _cut_at_links(raw: dict[str, Any], links: list[tuple[Box, str]]) -> list[tuple[dict[str, Any], str]]:
    """A run of letters in the pieces that lie on one link or on none."""
    x0, y0, x1, y1 = raw["bbox"]
    middle = (y0 + y1) / 2
    near = [(b, to) for b, to in links if b[1] - 1 <= middle <= b[3] + 1 and b[0] < x1 and x0 < b[2]]
    if not near:
        return [(raw, "")]
    out: list[tuple[list[dict[str, Any]], str]] = []
    for c in raw["chars"]:
        x = (c["bbox"][0] + c["bbox"][2]) / 2
        to = next((to for b, to in near if b[0] <= x <= b[2]), "")
        if out and out[-1][1] == to:
            out[-1][0].append(c)
        else:
            out.append(([c], to))
    pieces = []
    for chars, to in out:
        box = (chars[0]["bbox"][0], y0, chars[-1]["bbox"][2], y1)
        pieces.append(({**raw, "chars": chars, "bbox": box, "origin": chars[0]["origin"]}, to))
    return pieces


def spans_of(page: pymupdf.Page, mono_fonts: set[str], links: list[tuple[Box, str]], ink: Ink) -> list[Span]:
    """The page's text as styled runs, in the file's order."""
    out = []
    lines = [line for block in page.get_text("rawdict", flags=_FLAGS)["blocks"] for line in block.get("lines", [])]
    name_tall_signs(page, lines, _FLAGS)
    join_accents(lines)
    for line in lines:
        upright = line["dir"][0] > 0.99
        for whole in line["spans"]:
            for raw, link in _cut_at_links(whole, links) if whole["chars"] else []:
                if s := _span(raw, mono_fonts, upright):
                    s.link = link
                    out.append(s)
    measure_big(ink, out)
    return out


def _grey(color: tuple[float, ...] | None) -> float | None:
    if color is None:
        return None
    return sum(color) / len(color) if color else 0.0


def drawings_of(page: pymupdf.Page) -> list[Drawing]:
    """The page's vector shapes."""
    log = page.get_bboxlog()
    paths = [box for kind, box, *_ in log if kind in ("fill-path", "stroke-path", "fill-shade")]
    if len(paths) > MANY_PATHS:
        return [Drawing(tuple(b), None, tinted=False, plain=False) for b in paths]
    out = []
    for g in page.get_cdrawings():
        fill = g.get("fill")
        items = g["items"]
        box = tuple(g["rect"])
        straight = all(
            i[0] in ("re", "qu") or (i[0] == "l" and (abs(i[1][0] - i[2][0]) < 0.6 or abs(i[1][1] - i[2][1]) < 0.6))
            for i in items
        )
        # A box with round corners is still a box: four lines and four short curves.
        rounded = (
            len(items) <= 9 and fill is not None and any(i[0] == "l" for i in items) and any(i[0] == "c" for i in items)
        )
        tinted = fill is not None and max(fill, default=0) - min(fill, default=0) > 0.04
        stroke = _grey(g.get("color")) if "s" in g["type"] else None
        if g.get("fill_opacity", 1) == 0 or (
            fill is not None and min(fill) > 0.995 and stroke is not None and stroke < 0.9
        ):
            fill = None  # an outline, or a white box with one
        out.append(Drawing(box, _grey(fill), tinted=tinted, plain=straight or rounded))
    return out


def links_of(page: pymupdf.Page) -> list[tuple[Box, str]]:
    """The page's links: `@page:height` inside the book, an address outside it."""
    out = []
    for link in page.get_links():
        box = tuple(link["from"])
        uri = link.get("uri") or ""
        if uri.startswith(("https://", "http://", "mailto:")):
            out.append((box, uri))
        elif link.get("page", -1) >= 0 and link["kind"] in (pymupdf.LINK_GOTO, pymupdf.LINK_NAMED):
            to = link.get("to")
            out.append((box, f"@{link['page'] + 1}:{round(to.y) if to is not None else 0}"))
    return out


def read_page(page: pymupdf.Page, mono_fonts: set[str]) -> Page:
    """One page with its links laid on the text."""
    ink = Ink(page)
    spans = spans_of(page, mono_fonts, links_of(page), ink)
    # A letter printed several times for a bold look, or a hidden copy under a picture, counts once.
    seen: set[tuple[str, int, int]] = set()
    single = []
    for s in spans:
        spot = (s.text, round(s.x0), round(s.base))
        if spot not in seen:
            seen.add(spot)
            # What a program that made the file says about its own page breaks is not the book's.
            if not _BREAK.fullmatch(s.text.strip()):
                single.append(s)
    images = [tuple(i["bbox"]) for i in page.get_image_info()]
    area = page.rect
    return Page(
        page.number + 1,
        area.width,
        area.height,
        single,
        drawings_of(page),
        [b for b in images if b[2] - b[0] > 8 and b[3] - b[1] > 8],
        ink,
    )
