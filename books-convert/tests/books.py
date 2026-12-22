"""Invented files to convert: a small book with everything a page may hold, and files there is no book in."""

from pathlib import Path

import pymupdf

WIDTH, HEIGHT = 420, 595
LEFT, RIGHT = 60, 360
BODY, PITCH = 10.0, 13.0
TEXT = (
    "The lamp stood by the window and the river ran below it all night long while the keeper wrote down every boat "
    "that passed and every light that answered from the other side of the water until the morning came again."
)
WORDS = TEXT.split()


class Writer:
    """Sets lines on pages as a simple press would: a running head, a number at the foot, text between them."""

    def __init__(self) -> None:
        self.doc = pymupdf.open()
        self.number = 0
        self.y = 0.0

    def page(self, head: str = "") -> pymupdf.Page:
        """A new page; one without a running head is a chapter's first."""
        self.number += 1
        page = self.doc.new_page(width=WIDTH, height=HEIGHT)
        if head:
            page.insert_text((LEFT, 40), head, fontsize=8)
        page.insert_text((WIDTH / 2, HEIGHT - 30), str(self.number), fontsize=8)
        self.y = 80.0
        return page

    def line(self, text: str, *, size: float = BODY, font: str = "tiro", x: float = LEFT, gap: float = PITCH) -> None:
        """One line at the next height of the last page."""
        self.doc[-1].insert_text((x, self.y), text, fontsize=size, fontname=font)
        self.y += gap

    def paragraph(self, words: list[str], *, to: float = RIGHT, indent: float = 0) -> None:
        """Words set in lines that run to the edge."""
        font, line, x = pymupdf.Font("tiro"), "", LEFT + indent
        for word in words:
            longer = f"{line} {word}".strip()
            if x + font.text_length(longer, BODY) > to:
                self.line(line, x=x)
                line, x = word, LEFT
            else:
                line = longer
        self.line(line, x=x)

    def heading(self, text: str, size: float = 18) -> None:
        """A bold line apart from the text around it."""
        self.y += PITCH
        self.line(text, size=size, font="tibo", gap=2.2 * PITCH)


def small_book(path: Path) -> None:
    """Three chapters over eight pages, with an outline, printed contents, a list, code, a table and a figure."""
    w = Writer()
    w.page()
    w.line("The Keeper's Book", size=26, font="tibo")
    w.page()
    w.heading("Contents")
    for title, page in (("Boats", 3), ("Lights", 5), ("Water", 7), ("Ropes", 7), ("Bells", 7)):
        w.line(f"{title} " + ". " * 30 + str(page))
    w.page()
    w.heading("1 Boats")
    w.paragraph(WORDS * 3)
    w.paragraph(["Another", *WORDS, "and", "again", *WORDS, "with", "a", "won-"], indent=12)
    w.page("The Keeper's Book")
    w.paragraph(["derful", "end."])
    w.line("• the first boat", x=LEFT + 14)
    w.line("• the second boat", x=LEFT + 14)
    w.page()
    w.heading("2 Lights")
    w.paragraph(WORDS * 2)
    w.y += PITCH
    for code in ("def light(on):", "    if on:", "        return 1"):
        w.line(code, font="cour", size=9, gap=11)
    w.page("The Keeper's Book")
    w.paragraph(WORDS)
    _table(w)
    w.paragraph(WORDS)
    w.page()
    w.heading("3 Water")
    w.paragraph(WORDS * 2)
    _figure(w)
    w.page("The Keeper's Book")
    w.paragraph(WORDS)
    toc = [[1, "1 Boats", 3], [1, "2 Lights", 5], [1, "3 Water", 7], [2, "Ropes", 7], [2, "Bells", 7]]
    w.doc.set_toc(toc)
    w.doc.set_metadata({"title": "The Keeper's Book", "author": "A. Keeper"})
    w.doc.save(path)


def _table(w: Writer) -> None:
    page, top = w.doc[-1], w.y + 4
    rows = [("Boat", "Lamps"), ("Heron", "2"), ("Otter", "5")]
    for k, row in enumerate(rows):
        for x, cell in zip((LEFT + 6, LEFT + 156), row, strict=True):
            page.insert_text((x, top + 13 + 18 * k), cell, fontsize=BODY, fontname="tibo" if k == 0 else "tiro")
    for k in range(len(rows) + 1):
        page.draw_line((LEFT, top + 18 * k), (RIGHT, top + 18 * k), width=0.6)
    for x in (LEFT, LEFT + 150, RIGHT):
        page.draw_line((x, top), (x, top + 18 * len(rows)), width=0.6)
    w.y = top + 18 * len(rows) + 2.4 * PITCH


def _figure(w: Writer) -> None:
    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 120, 80), False)
    pix.set_rect(pix.irect, (120, 160, 190))
    w.doc[-1].insert_image(pymupdf.Rect(LEFT + 60, w.y, LEFT + 240, w.y + 110), pixmap=pix)
    w.y += 110 + PITCH
    w.line("Figure 1: The river at night.", size=9, x=LEFT + 70)


def pictures_only(path: Path) -> None:
    """Pages of a scanned book: a picture each, and no letters."""
    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 60, 80), False)
    pix.set_rect(pix.irect, (240, 235, 220))
    doc = pymupdf.open()
    for _ in range(4):
        page = doc.new_page(width=WIDTH, height=HEIGHT)
        page.insert_image(page.rect, pixmap=pix)
    doc.save(path)


def locked(path: Path) -> None:
    """A file that opens only with a password."""
    doc = pymupdf.open()
    doc.new_page().insert_text((72, 72), "nobody reads this")
    doc.save(path, encryption=pymupdf.PDF_ENCRYPT_AES_256, user_pw="user", owner_pw="owner")
