"""Joins what page and column breaks cut, puts captions with their pictures and nests lists."""

import re

from books_convert.model import Block
from books_convert.styles import Joiner, strip
from books_convert.survey import Survey

_END = re.compile(r"[.!?:;。！？：；…][\"'”’）)\]]*$")
# What may stand between two halves of a paragraph: things set at the top or the foot of a page.
_FLOATS = ("fig", "cap", "table", "foot", "side")


def _open_end(block: Block, seen: Survey) -> bool:
    """Whether a paragraph's last line runs to the edge without an end."""
    return not _END.search(strip(block.html)) and block.right < 2.5 * seen.body


def _goes_on(a: Block, b: Block, seen: Survey) -> bool:
    if b.kind != "p" or a.kind not in ("p", "li", "more") or abs(a.size - b.size) > 0.6:
        return False
    head, tail = strip(b.html), strip(a.html)
    if not head or not tail:
        return False
    if tail.endswith("-") and head[0].islower():
        return True
    if head[0].islower() and not re.search(r"[.!?。！？]$", tail):
        return True
    # A page may end with a full line that happens to close a sentence: the next one is then indented or not.
    return _open_end(a, seen) and b.x < 0.6 * seen.body


def _page_mark(page: int) -> str:
    return f'<a class="pg" data-p="{page}"></a>'


def _same_head(a: Block, b: Block) -> bool:
    return bool(a.rows and b.rows) and [strip(c.html) for c in a.rows[0]] == [strip(c.html) for c in b.rows[0]]


def _join_tables(a: Block, b: Block) -> bool:
    """A table that goes on over the page repeats its head, or has the same columns right at the page's top."""
    if (
        not a.rows
        or not b.rows
        or sum(c.cols for c in a.rows[-1]) != sum(c.cols for c in b.rows[0])
        or b.page != a.page_end + 1
    ):
        return False
    more = b.rows[1:] if _same_head(a, b) else b.rows
    if more is b.rows and (not b.top or (a.caption and b.caption)):
        return False
    if more:
        more[0][0].page = b.page
        a.rows += more
    a.page_end = b.page
    return True


def _join_flow(out: list[Block], b: Block, seen: Survey, joiner: Joiner) -> bool:
    """Join a block to the last one of its kind when a break cut them apart."""
    floats = 0
    for a in reversed(out[-8:]):
        if a.kind in _FLOATS and b.kind == "p":
            floats += 1
            continue
        break
    else:
        return False
    if not (b.top or floats) or b.page - a.page_end > 1:
        return False
    if b.kind == "code" and a.kind == "code" and b.page == a.page_end + 1 and not floats:
        a.code[-1:] = [a.code[-1]]
        a.code += [_page_mark(b.page) + b.code[0], *b.code[1:]]
        a.page_end = b.page
        return True
    if _goes_on(a, b, seen):
        mark = _page_mark(b.page) if b.page != a.page_end else ""
        joined = joiner.join(a.html, b.html)
        cut = len(joined) - len(b.html)
        a.html = joined[:cut] + mark + joined[cut:] if joined.endswith(b.html) else joined + mark
        a.right, a.page_end = b.right, b.page
        return True
    return False


def _captions(blocks: list[Block]) -> list[Block]:
    """A caption joins the figure above it or the table or figure below it."""
    out: list[Block] = []
    for k, b in enumerate(blocks):
        words = strip(b.html) if b.kind == "cap" else ""
        if words:
            table = re.match(r"\s*(table|tab|表)", words, re.IGNORECASE) is not None
            above = out[-1] if out else None
            after = blocks[k + 1] if k + 1 < len(blocks) else None
            fits_above = (
                above is not None and above.kind in ("fig", "table") and not above.caption and above.page == b.page
            )
            fits_below = after is not None and after.kind in ("fig", "table") and after.page == b.page
            if fits_above and (not table or not fits_below or (above is not None and above.kind == "table")):
                assert above is not None
                above.caption = b.html
                continue
            if fits_below:
                assert after is not None
                after.caption = b.html
                continue
        out.append(b)
    return out


def _split_figures(blocks: list[Block]) -> list[Block]:
    """Pieces of one figure that stand side by side keep their order; empty ones go."""
    return [b for b in blocks if b.kind != "fig" or b.image]


def stitch(blocks: list[Block], seen: Survey, joiner: Joiner) -> list[Block]:
    """The book's blocks in one stream."""
    out: list[Block] = []
    for b in _captions(_split_figures(blocks)):
        if b.kind == "table" and out:
            prev = next((o for o in reversed(out[-4:]) if o.kind not in ("foot", "cap")), None)
            if prev is not None and prev.kind == "table" and _join_tables(prev, b):
                continue
        if b.kind in ("p", "code") and out and _join_flow(out, b, seen, joiner):
            continue
        out.append(b)
    return out


def head_levels(blocks: list[Block], outlined: bool) -> None:
    """Give headings the outline does not name a level: by the size of their type, below those it names."""
    sizes = sorted({round(b.size, 1) for b in blocks if b.kind == "h" and not b.level}, reverse=True)
    named = [b for b in blocks if b.kind == "h" and b.level]
    deepest = max((b.level for b in named), default=0)
    for b in blocks:
        if b.kind != "h" or b.level:
            continue
        if outlined:
            # A heading inside a section the outline names stands one level below it.
            b.level = min(6, deepest + 1)
        else:
            b.level = min(6, sizes.index(round(b.size, 1)) + 1)
