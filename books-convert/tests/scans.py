"""An invented book as a scanner leaves it, and what a model would read off its pages."""

from pathlib import Path

import pymupdf
from ziyixi_proto.books.convert.v1 import books_convert_service_pb as pb
from ziyixi_proto.books.convert.v1.books_convert_service_pb import PageBlock_Kind as Kind

from tests import books


def scan(path: Path, *, hidden: bool = False) -> None:
    """The small book with every page a picture; `hidden` keeps its letters behind them, as scanners do."""
    printed = path.with_name("printed.pdf")
    books.small_book(printed)
    source, out = pymupdf.open(printed), pymupdf.open()
    for old in source:
        page = out.new_page(width=old.rect.width, height=old.rect.height)
        if hidden:
            page.insert_text((60, 80), old.get_text(), fontsize=6, render_mode=3)
        page.insert_image(page.rect, pixmap=old.get_pixmap(dpi=110))
    out.save(path)


def block(kind: Kind, text: str = "", **more: object) -> pb.PageBlock:
    """One piece of a page."""
    return pb.PageBlock(kind=kind, text=text, **more)


# The figure of page 7 as `books` draws it, a little too small on every side, as a model says it.
FIGURE = pymupdf.Rect(127.5, 199.6, 292.5, 309.6)
CUT = [315, 345, 685, 510]

READ: dict[int, list[pb.PageBlock]] = {
    1: [block(Kind.HEADING, "The Keeper's Book", level=1)],
    2: [block(Kind.HEADING, "Contents", level=2), block(Kind.ITEM, "Boats", level=1)],
    3: [
        block(Kind.HEADING, "Chapter 1", level=1),
        block(Kind.HEADING, "<b>Boats</b>", level=1),
        block(Kind.TEXT, "The lamp stood by the <i>window</i> & the river ran.<sup>1</sup>"),
        block(Kind.TEXT, "Another keeper won-"),
        block(Kind.NOTE, "<sup>1</sup> It still does."),
        block(Kind.RUNNING, "3"),
    ],
    4: [
        block(Kind.RUNNING, "4 The Keeper's Book"),
        block(Kind.TEXT, "derful end.", continued=True),
        block(Kind.ITEM, "• the first boat", level=1),
        block(Kind.ITEM, "1. the mast", level=2),
        block(Kind.ITEM, "• the second boat", level=1),
    ],
    5: [
        block(Kind.HEADING, "Chapter 2 Lights", level=1),
        block(Kind.TEXT, "One light\nTwo lights\nNo light"),
        block(Kind.CODE, "    if on:\n        return a < b"),
        block(Kind.RUNNING, "5"),
    ],
    6: [
        block(Kind.TABLE, "Boat | Lamps\nHeron | 2\nOtter | 5", box=[140, 200, 860, 300]),
        block(Kind.CAPTION, "Table 1: The boats."),
        block(Kind.RUNNING, "The Keeper's Book 6"),
    ],
    7: [
        block(Kind.HEADING, "Chapter 3 Water", level=1),
        block(Kind.PICTURE, "", box=CUT),
        block(Kind.CAPTION, "Figure 1: The river at night."),
        block(Kind.RUNNING, "7"),
    ],
}


def reading(number: int) -> pb.PageReading | None:
    """What a model says of a page; nobody can read the last one."""
    return pb.PageReading(blocks=READ[number]) if number in READ else None
