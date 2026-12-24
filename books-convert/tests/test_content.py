"""Page and file boundaries exercised with invented, in-memory PDFs."""

import json
import re
import tempfile
import unittest
from pathlib import Path

import pymupdf

from books_convert import apart
from books_convert.book import Converted, convert
from books_convert.files import files
from books_convert.flow import Outline, contents_lines
from books_convert.letters import plain
from books_convert.model import Line
from books_convert.scan import convert_scan, is_scan

TEXT = "The lamp stood by the window and the river ran below it all night long while the keeper wrote it down. "
COUNTS = [
    ("Harbour", "12.5", "19"),
    ("River mouth", "7.1", "11"),
    ("Old bridge", "3.0", "6"),
    ("Mill weir", "2.2", "5"),
    ("North quay", "9.4", "14"),
    ("South quay", "8.8", "13"),
    ("Upper lock", "1.8", "4"),
]
CMAP = b"""/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def /CMapType 2 def
1 begincodespacerange <00> <FF> endcodespacerange
2 beginbfchar <41> <D835> <42> <0042> endbfchar
endcmap end end"""


def prose(doc: pymupdf.Document) -> None:
    page = doc.new_page(width=420, height=595)
    page.insert_textbox((50, 60, 370, 535), f"Page {len(doc)} begins here. " + TEXT * 8, fontsize=10)


def made(count: int = 4) -> pymupdf.Document:
    doc = pymupdf.open()
    for _ in range(count):
        prose(doc)
    return doc


def landscape(doc: pymupdf.Document) -> None:
    page = doc.new_page(width=420, height=595)
    page.set_rotation(90)
    for line in range(12):
        at = pymupdf.Point(60, 60 + 14 * line) * page.derotation_matrix
        page.insert_text(at, f"Heron boat {line} carries wheat over water", fontsize=10, rotate=90)


def table(entries: list[tuple[str, str, str]], rule: int = 17) -> pymupdf.Document:
    doc = made()
    page = doc.new_page(width=420, height=595)
    page.insert_textbox((50, 40, 370, 120), TEXT * 2, fontsize=10)
    page.draw_line((70, 150), (350, 150), width=1)
    page.draw_line((70, 150 + rule), (350, 150 + rule), width=0.6)
    for line, row in enumerate(entries):
        for x, words in zip((75, 200, 300), row, strict=True):
            if words:
                y = 12 * (line + 1)
                page.insert_text((x, 150 + y + (6 if y > rule else 0)), words, fontsize=10)
    foot = 174 + 12 * len(entries)
    page.draw_line((70, foot - 8), (350, foot - 8), width=1)
    page.insert_textbox((50, foot + 20, 370, foot + 120), TEXT * 3, fontsize=10)
    return doc


def numbers(doc: pymupdf.Document, first: int, last: int, y: int = 100) -> None:
    for line, n in enumerate(range(first, last)):
        doc[-1].insert_text((50, y + 12 * line), str(n * 10), fontsize=9, fontname="cour")


def with_dots(labels: list[str]) -> pymupdf.Document:
    doc = made(2)
    page = doc.new_page(width=420, height=595)
    page.insert_textbox(
        (50, 40, 370, 130),
        "The play was first given in the old hall by the river on a cold night of March. " * 3,
        fontsize=10,
    )
    titles = ["The Keeper", "His daughter", "A sailor", "The miller", "A stranger", "First boatman"]
    for line, (part, label) in enumerate(zip(titles, labels, strict=True)):
        page.insert_text((60, 160 + 13 * line), f"{part} {'. ' * 30}{label}", fontsize=10)
    page.insert_text((50, 280), "The hall burned down in the year after.", fontsize=10)
    return doc


class Content(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "input.pdf"

    def convert(self, doc: pymupdf.Document) -> tuple[Converted, str]:
        doc.save(self.path)
        result = convert(self.path)
        return result, "\n".join(row for chapter in result.written.chapters for row in chapter.rows)

    def test_display_rotation_keeps_the_words(self) -> None:
        doc = made()
        landscape(doc)
        book, rows = self.convert(doc)
        self.assertIn("Heron", rows)
        self.assertTrue(any("Heron" in row[3] for row in book.written.search))

    def test_sideways_table(self) -> None:
        doc = made()
        page = doc.new_page(width=420, height=595)

        def at(x: int, y: int) -> pymupdf.Point:
            return pymupdf.Point(y, 595 - x)

        for k in range(5):
            page.draw_line(at(60, 80 + 18 * k), at(500, 80 + 18 * k), width=0.6)
        for k, (a, b) in enumerate([("Boat", "Lamps"), ("Heron", "2"), ("Otter", "5"), ("Swift", "7")]):
            page.insert_text(at(66, 93 + 18 * k), a, fontsize=10, rotate=90)
            page.insert_text(at(286, 93 + 18 * k), b, fontsize=10, rotate=90)
        _, rows = self.convert(doc)
        self.assertIn('data-p="5"', rows)
        self.assertIn("Otter", rows)

    def test_rotated_book_is_not_empty(self) -> None:
        doc = made(0)
        for _ in range(4):
            landscape(doc)
        doc.save(self.path)
        target = self.path.parent / "book"
        target.mkdir()
        said: list[dict[str, object]] = []
        apart.run(self.path, target, lambda **line: said.append(line))
        self.assertGreater(json.loads((target / "book.json").read_text())["n"], 0)
        self.assertIn({"lost": 0}, said)

    def test_a_text_book_without_a_single_readable_word_is_refused(self) -> None:
        doc = made(0)
        for _ in range(3):
            page = doc.new_page(width=420, height=595)
            for k in range(6):
                page.insert_text((60, 100 + k * 14), f"Chapter number {k} " + ". " * 25 + str(k + 1), fontsize=10)
        doc.save(self.path)
        self.assertFalse(is_scan(doc))
        with self.assertRaises(apart.Refused) as refused:
            apart.run(self.path, self.path.parent / "book", lambda **_: None)
        self.assertEqual(refused.exception.cause, "PICTURES_ONLY")

    def test_a_short_sideways_page_stays_visible(self) -> None:
        doc = made()
        page = doc.new_page(width=420, height=595)
        page.insert_text((200, 400), "Landing", fontsize=10, rotate=90)
        book, rows = self.convert(doc)
        self.assertIn('data-p="5"', rows)
        self.assertTrue(any(picture.page == 5 for picture in book.pictures))

    def test_numbers_alone_are_a_listing(self) -> None:
        doc = made()
        doc.new_page(width=420, height=595).insert_text(
            (50, 80), "The loop prints its numbers one under the other:", fontsize=10
        )
        numbers(doc, 1, 6)
        doc[-1].insert_text((50, 200), "So the keeper knows how many boats came by.", fontsize=10)
        _, rows = self.convert(doc)
        self.assertIn("50", rows.split("<code>")[1].split("</code>")[0])

    def test_numbers_continue_on_a_second_page(self) -> None:
        doc = made()
        doc.new_page(width=420, height=595).insert_text(
            (50, 80), "The loop prints its numbers one under the other:", fontsize=10
        )
        numbers(doc, 1, 30)
        doc.new_page(width=420, height=595)
        numbers(doc, 30, 40, 60)
        prose(doc)
        _, rows = self.convert(doc)
        self.assertIn("290", rows)
        self.assertIn("390", rows)

    def test_a_printed_table_of_numbers_keeps_its_first_column(self) -> None:
        self.assertEqual(self.listing([(str(n), str(n * 150)) for n in range(1, 6)])[0], "1     150")

    def test_the_numbers_beside_a_program_are_none_of_its_words(self) -> None:
        rows = [("1", "boats = 0"), ("2", "for lamp in river:"), ("3", "    boats += 1"), ("4", "print(boats)")]
        self.assertEqual(self.listing(rows)[0], "boats = 0")

    def listing(self, rows: list[tuple[str, str]]) -> list[str]:
        """The code lines of a page that shows `rows` in a code font, their first halves in a column of their own."""
        doc = made()
        page = doc.new_page(width=420, height=595)
        page.insert_text((50, 80), "The loop prints what the keeper has counted so far:", fontsize=10)
        for line, row in enumerate(rows):
            for x, words in zip((50, 82.4), row, strict=True):
                page.insert_text((x, 100 + 12 * line), words, fontsize=9, fontname="cour")
        page.insert_text((50, 200), "So the keeper knows how many boats came by.", fontsize=10)
        _, html = self.convert(doc)
        return re.sub(r"</?i[^>]*>", "", html.split("<code>")[1].split("</code>")[0]).split("\n")

    def test_two_line_label_preserves_its_neighbour(self) -> None:
        entries = [
            ("Place", "mean", "most"),
            *COUNTS,
            ("All the places on the upper river,", "", ""),
            ("both banks", "5.6", "91"),
            ("Lower lock", "4.4", "8"),
        ]
        _, rows = self.convert(table(entries))
        self.assertEqual(rows.count("5.6"), 1)
        self.assertIn("91", rows)

    def test_two_headers_under_one(self) -> None:
        _, rows = self.convert(table([("", "Boats seen per night", ""), ("Place", "mean", "most"), *COUNTS], 29))
        self.assertEqual(rows.count("most"), 1)
        self.assertEqual(rows.count("mean"), 1)

    def test_names_ending_in_dotted_i_are_not_roman_numbers(self) -> None:
        names = [Line(10 * n, [], text=f"Player {n} .... İ") for n in range(6)]
        self.assertEqual(contents_lines(names, Outline()), [])

    def test_cast_and_prices_with_leader_dots_stay(self) -> None:
        for labels in (["Hale", "Moss", "Reed", "Webb", "Lowe", "Dunn"], ["4", "7", "3", "6", "1", "2"]):
            with self.subTest(labels=labels):
                _, rows = self.convert(with_dots(labels))
                self.assertIn("The hall burned down", rows)
                self.assertIn("The Keeper", rows)
                self.path.unlink()

    def test_printed_entries_do_not_take_neighbouring_prose(self) -> None:
        for pages in (["2", "3", "5", "7", "7", "9"], ["i", "ii", "iv", "v", "vi", "x"]):
            with self.subTest(pages=pages):
                _, rows = self.convert(with_dots(pages))
                self.assertIn("The hall burned down", rows)
                self.assertNotIn("First boatman", rows)
                self.path.unlink()

    def test_tall_figure_and_unread_scan(self) -> None:
        for width, height, box in ((800, 14000, (200, 3000, 740, 9000)), (390, 8000, (0, 0, 390, 8000))):
            with self.subTest(width=width):
                doc = made(0)
                pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 120, 80), False)
                pix.set_rect(pix.irect, (120, 160, 190))
                page = doc.new_page(width=width, height=height)
                page.insert_image(box, pixmap=pix, keep_proportion=False)
                if width == 800:
                    for k in range(20):
                        page.insert_textbox((60, 60 + 70 * k, 740, 120 + 70 * k), TEXT * 2, fontsize=11)
                doc.save(self.path)
                book = convert(self.path) if width == 800 else convert_scan(doc, lambda _: None)
                output = list(files(self.path, book))
                self.assertEqual(output[-1].path, "book.json")
                self.assertTrue(any(file.path.startswith("f/") and file.body[8:12] == b"WEBP" for file in output))
                self.path.unlink()

    def test_broken_unicode_map_loses_only_the_broken_character(self) -> None:
        doc = made()
        page = doc.new_page(width=420, height=595)
        page.insert_text((50, 80), "The keeper writes A for the first boat", fontsize=10)
        xref = doc.get_new_xref()
        doc.update_object(xref, "<<>>")
        doc.update_stream(xref, CMAP, new=True)
        doc.xref_set_key(page.get_fonts()[0][0], "ToUnicode", f"{xref} 0 R")
        result, rows = self.convert(doc)
        self.assertEqual(list(files(self.path, result))[-1].path, "book.json")
        self.assertIn("first boat", rows)
        self.assertEqual(plain("X\ud835Y\udc34Z"), "XYZ")
        self.assertEqual(plain("X𝔞Y"), "X𝔞Y")

    def test_remote_jump_is_not_a_local_link(self) -> None:
        doc = made()
        doc[1].insert_text((50, 400), "See the other volume for the lamps.", fontsize=10)
        doc[1].insert_link(
            {
                "kind": pymupdf.LINK_GOTOR,
                "from": pymupdf.Rect(48, 388, 250, 404),
                "file": "another.pdf",
                "page": 3,
                "to": pymupdf.Point(0, 0),
            }
        )
        _, rows = self.convert(doc)
        self.assertIn("other volume", rows)
        self.assertNotIn('href="#', rows)

    def test_omitted_sideways_body_words_are_counted(self) -> None:
        doc = made()
        doc[2].insert_text((220, 410), "sideways omitted passage", fontsize=10, rotate=90)
        output, rows = self.convert(doc)
        self.assertNotIn("sideways", rows)
        self.assertGreater(output.lost_share, 0)
        self.assertEqual(output.lost["sideways"], 1)
        about = json.loads(next(f.body for f in files(self.path, output) if f.path == "book.json"))
        self.assertNotIn("v", about)
        progress: list[dict[str, object]] = []
        apart.run(self.path, self.path.parent / "book", lambda **line: progress.append(line))
        self.assertIn({"lost": round(output.lost_share * 1000)}, progress)
        self.assertNotIn("omitted", json.dumps(progress))
