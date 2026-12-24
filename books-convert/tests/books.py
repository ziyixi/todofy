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


BOATS = [("Boat", "Lamps"), ("Heron", "2"), ("Otter", "5")]


def _table(w: Writer, rows: list[tuple[str, str]] = BOATS) -> None:
    page, top = w.doc[-1], w.y + 4
    for k, row in enumerate(rows):
        for x, cell in zip((LEFT + 6, LEFT + 156), row, strict=True):
            page.insert_text((x, top + 13 + 18 * k), cell, fontsize=BODY, fontname="tibo" if k == 0 else "tiro")
    for k in range(len(rows) + 1):
        page.draw_line((LEFT, top + 18 * k), (RIGHT, top + 18 * k), width=0.6)
    for x in (LEFT, LEFT + 150, RIGHT):
        page.draw_line((x, top), (x, top + 18 * len(rows)), width=0.6)
    w.y = top + 18 * len(rows) + 2.4 * PITCH


def _tinted_table(w: Writer) -> None:
    """Cells of a light tint, the first ones much wider than their words."""
    page, top = w.doc[-1], w.y
    for k, name in enumerate(("Name", "Oar", "Sail", "Rope", "Keel", "Mast", "Bell", "Lamp")):
        for x0, x1, cell in ((LEFT, LEFT + 150, name), (LEFT + 150, RIGHT, str(k) if k else "Count")):
            page.draw_rect((x0, top + 16 * k, x1, top + 16 * k + 16), color=None, fill=(0.94, 0.94, 0.94))
            page.insert_text((x0 + 6, top + 16 * k + 11), cell, fontsize=BODY, fontname="tiro")
    # The third name fills its cell, and a blank is printed between it and the next.
    font, foot = pymupdf.Font("tiro"), top + 16 * 3 + 11
    page.insert_text((LEFT + 148 - font.text_length("of hemp", BODY), foot), "of hemp", fontsize=BODY, fontname="tiro")
    page.insert_text((LEFT + 148, foot), " ", fontsize=BODY, fontname="cour")
    w.y = top + 16 * 8 + 2 * PITCH


def _figure(w: Writer) -> None:
    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 120, 80), False)
    pix.set_rect(pix.irect, (120, 160, 190))
    w.doc[-1].insert_image(pymupdf.Rect(LEFT + 60, w.y, LEFT + 240, w.y + 110), pixmap=pix)
    w.y += 110 + PITCH
    w.line("Figure 1: The river at night.", size=9, x=LEFT + 70)


def ruled_titles(path: Path) -> None:
    """Chapters under an ornamental rule as wide as the table that follows them, one with a caption and one without."""
    w = Writer()
    w.page()
    w.line("The Keeper's Book", size=26, font="tibo")
    for title, caption in (("1 Boats", "Table 1: The boats."), ("2 Lamps", "")):
        w.page().draw_line((LEFT, 62), (RIGHT, 62), width=2)
        w.heading(title)
        if caption:
            w.line(caption, x=LEFT + 90)
        _table(w)
        for _ in range(3):
            w.paragraph(WORDS)
    w.doc.save(path)


def ruled_pages(path: Path) -> None:
    """Pages with a rule under the running head, as wide as the tables and the framed listing that stand on them."""
    w = Writer()
    for k in range(6):
        w.page("The Keeper's Book").draw_line((LEFT, 47), (RIGHT, 47), width=0.4)
        w.paragraph([WORDS[k].title(), *WORDS])
        _table(w)
    w.page("The Keeper's Book")
    for y in (w.y - 12, w.y + 46):
        w.doc[-1].draw_line((LEFT, y), (RIGHT, y), width=0.6)
    for code, remark in (("boats = 5;", "// all"), ("light(boats);", "// at dusk"), ("wait();", "// for dawn")):
        w.line(code, font="cour", size=9, gap=0)
        w.line(remark, font="cour", size=9, x=LEFT + 150, gap=18)
    w.y += 2 * PITCH
    _tinted_table(w)
    w.doc.save(path)


def catalogue(path: Path) -> None:
    """A table at the top of every page, other words in each."""
    w = Writer()
    for k in range(6):
        w.page("The Keeper's Book")
        w.y = 60
        _table(w, [(WORDS[k + n], WORDS[k + n + 12]) for n in (0, 6, 18)])
        w.paragraph(WORDS)
    w.doc.save(path)


SHORE = (
    "Ropes were counted at dawn and hung to dry along a white wall, for no harbour keeps its ropes wet; two children "
    "sorted bells by tone, rang each once, and put any cracked one aside until old smiths came up from town."
)
NEAR, FAR = (40, 202), (218, 380)
ACROSS = "Whoever reads this line reads it from the left to the right, since it was set over both columns at once."


def _set(page: pymupdf.Page, words: list[str], edges: tuple[int, int], y: float) -> None:
    """Words in lines that all fill the column, but for the last."""
    font, room, size = pymupdf.Font("tiro"), edges[1] - edges[0], 8.9
    wide = {word: font.text_length(word, size) for word in words}
    while words:
        n = 1
        while n < len(words) and sum(wide[word] for word in words[: n + 1]) + 0.25 * size * n <= room:
            n += 1
        line, words = words[:n], words[n:]
        blank = (room - sum(wide[word] for word in line)) / (n - 1) if words else 0.25 * size
        x = float(edges[0])
        for word in line:
            page.insert_text((x, y), word, fontsize=size, fontname="tiro")
            x += wide[word] + blank
        y += 1.2 * size


def paper(path: Path) -> None:
    """A paper in two columns. On its first page more lines run over both than elsewhere, and its last one holds the
    references, in print that two sizes a hair apart make up, beside a program of short lines."""
    doc = pymupdf.open()
    first = doc.new_page(width=WIDTH, height=HEIGHT)
    first.insert_text((90, 60), "Lamps on Rivers", fontsize=20, fontname="tibo")
    for k in range(6):
        _set(first, [*ACROSS.split(), *ACROSS.split()[:3]], (NEAR[0], FAR[1]), 90 + 25 * k)
    for edges, words in ((NEAR, WORDS), (FAR, SHORE.split())):
        _set(first, words * 2, edges, 260)
    for k in range(1, 5):
        page = doc.new_page(width=WIDTH, height=HEIGHT)
        for edges, words in ((NEAR, WORDS), (FAR, SHORE.split())):
            _set(page, (words * 5)[k:], edges, 60)
    last = doc.new_page(width=WIDTH, height=HEIGHT)
    for k, name in enumerate(("Heron", "Otter", "Teal", "Swan", "Crane", "Gull", "Tern")):
        lines = ((f"{name} and others, 1901. On keeping lamps", 7.0), ("beside a river. The Boat Press.", 6.9))
        for n, (line, size) in enumerate(lines):
            last.insert_text((NEAR[0] + 8 * n, 60 + 20 * k + 8.4 * n), line, fontsize=size, fontname="tiro")
    _set(last, WORDS * 2, NEAR, 230)
    for k, step in enumerate(("while dark", "light(lamp)", "wait(hour)", "count(boats)", "ring(bell)", "note(count)")):
        last.insert_text((FAR[0] + 10 * (k > 0), 62 + 14 * k), step, fontsize=9, fontname="tiro")
    last.insert_text((FAR[0], 162), "end while", fontsize=9, fontname="tibo")
    doc.save(path)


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
