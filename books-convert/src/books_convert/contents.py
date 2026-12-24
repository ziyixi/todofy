"""The table of contents the reader shows: the file's own where it has one, else the headings found on the pages."""

from collections import defaultdict
from collections.abc import Sequence

from books_convert.flow import Outline
from books_convert.letters import key, name_key
from books_convert.model import Block
from books_convert.styles import strip

# Level, title, chapter, block, page of the file, and the letters of the book before it.
Entry = tuple[int, str, int, str, int, int]
# Fewer entries than this are bookmarks ("Cover", "Text"), not a table of contents.
_FEW = 3
# A block shorter than this many letters may be a title with the end of a formula before it.
_LINE = 160


class _Finder:
    """Finds the block each entry of a file's outline leads to."""

    def __init__(self, blocks: Sequence[Block]) -> None:
        self.blocks = blocks
        self.on: dict[int, list[int]] = defaultdict(list)
        for k, block in enumerate(blocks):
            self.on[block.page].append(k)
        self.taken: set[int] = set()
        self.last = 0

    def _heading(self, names: set[str], *pages: int) -> int | None:
        """The heading of that name on the first of the pages: whole before in part, below the last one before above."""
        for page in pages:
            heads = [k for k in self.on.get(page, ()) if self.blocks[k].kind == "h" and k not in self.taken]
            heads.sort(key=lambda k: k < self.last)
            texts = {k: strip(self.blocks[k].html) for k in heads}
            for k in heads:
                if names & {key(texts[k]), name_key(texts[k])}:
                    return k
            for k in heads:
                own = key(texts[k])
                if own and any(own.startswith(n) or own.endswith(n) or n.endswith(own) for n in names):
                    return k
        return None

    def _line(self, names: set[str], page: int) -> int | None:
        """The block of the page that is the title without looking like a heading, or else the one it opens or ends."""
        part = None
        for k in (k for k in self.on.get(page, ()) if k not in self.taken):
            block = self.blocks[k]
            text = strip(block.html) or "\n".join(map(strip, block.code[:3]))
            own = {key(text), name_key(text)}
            if names & own:
                return k
            opens = any(one.startswith(name) for one in own for name in names)
            ends = len(text) < _LINE and any(key(text).endswith(name) for name in names)
            if part is None and (opens or ends):
                part = k
        return part

    def find(self, title: str, page: int) -> tuple[int, bool] | None:
        """The block an entry leads to, and whether it is there by name; None when nothing of the page is left."""
        names = {key(title), name_key(title)} - {""}
        hit = self._heading(names, page)
        if hit is None:
            hit = self._line(names, page)
        if hit is None:
            # A page off, as the first page of a chapter often is.
            hit = self._heading(names, page + 1, page - 1)
        if hit is not None:
            self.taken.add(hit)
            self.last = hit
            return hit, True
        # Not printed as it is called, or drawn as a picture: the top of its page, below what was found there already.
        start = next((self.on[near][0] for near in (page, page + 1) if near in self.on), None)
        if start is None:
            return None
        if self.last in self.on[self.blocks[start].page]:
            start = max(start, self.last)
        self.last = start
        return start, False


def _own(blocks: Sequence[Block], outline: Outline, found: int) -> list[tuple[int, str, int, bool]]:
    """The outline's entries with the blocks they lead to, and whether by name; empty when its titles are not on the
    pages, but `found` headings are."""
    finder = _Finder(blocks)
    out: list[tuple[int, str, int, bool]] = []
    entries = named = 0
    for page in sorted(outline.entries):
        for level, title in outline.entries[page]:
            entries += 1
            hit = finder.find(title, page)
            if hit is None:
                continue
            at, by_name = hit
            named += by_name
            # The page often says a heading in full, with its number.
            printed = strip(blocks[at].html).strip() if by_name and blocks[at].kind == "h" else ""
            out.append((level, printed if printed and key(title) in key(printed) else title, at, by_name))
    return out if len(out) >= _FEW and (named >= entries / 3 or found < _FEW) else []


def contents(blocks: Sequence[Block], outline: Outline, places: dict[str, tuple[int, int]]) -> list[Entry]:
    """The book's contents. `places` holds the chapter of every block and the letters before it."""
    found = [(b.level, strip(b.html), k) for k, b in enumerate(blocks) if b.kind == "h"]
    own = _own(blocks, outline, len(found))
    rows = [(level, title, k) for level, title, k, _ in own] or found
    if len({level for level, _, _, _ in own}) == 1:
        # An outline of one level, its chapters: the headings between them stay, one level down.
        level, named = own[0][0], {k for _, _, k, by_name in own if by_name}
        rows += [(max(level + 1, deep), title, k) for deep, title, k in found if k not in named]
    rows.sort(key=lambda row: row[2])
    return [
        (level, title, places[blocks[k].ident][0], blocks[k].ident, blocks[k].page, places[blocks[k].ident][1])
        for level, title, k in rows
    ]
