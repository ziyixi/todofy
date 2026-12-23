"""A scanned book comes out as the text a model read off its pages, and shows what the model could not read."""

import io
import json
import math
import random
import re
import tempfile
import unittest
from pathlib import Path

import pymupdf
from PIL import Image
from ziyixi_proto.books.convert.v1 import books_convert_service_pb as pb
from ziyixi_proto.books.convert.v1.books_convert_service_pb import PageBlock_Kind as Kind

from books_convert.book import Converted
from books_convert.files import files
from books_convert.scan import convert_scan, is_scan, markup, picture
from books_convert.styles import strip
from tests import books, scans


class ScannedBook(unittest.TestCase):
    """What the files of the small book hold after it went through a scanner and a model."""

    path: Path
    book: Converted
    files: dict[str, bytes]
    about: dict
    rows: list[str]

    @classmethod
    def setUpClass(cls) -> None:
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        cls.path = Path(folder.name) / "book.pdf"
        scans.scan(cls.path)
        cls.book = convert_scan(pymupdf.open(cls.path), scans.reading)
        cls.files = {file.path: file.body for file in files(cls.path, cls.book)}
        cls.about = json.loads(cls.files["book.json"])
        cls.rows = [row for chapter in cls.about["chapters"] for row in json.loads(cls.files[chapter["f"]])]

    def row(self, words: str) -> str:
        return next(row for row in self.rows if words in row)

    def test_only_a_file_of_pictures_is_a_scan(self) -> None:
        self.assertTrue(is_scan(pymupdf.open(self.path)))
        with tempfile.TemporaryDirectory() as folder:
            scans.scan(Path(folder) / "hidden.pdf", hidden=True)
            self.assertTrue(is_scan(pymupdf.open(Path(folder) / "hidden.pdf")), "letters nobody sees do not count")
            books.small_book(Path(folder) / "printed.pdf")
            self.assertFalse(is_scan(pymupdf.open(Path(folder) / "printed.pdf")))

    def test_a_page_is_drawn_as_large_as_the_model_looks(self) -> None:
        doc = pymupdf.open()
        for width, height in ((420, 595), (2480, 3508), (1200, 600), (100, 3000)):
            data = picture(doc.new_page(width=width, height=height))
            self.assertLessEqual(len(data), 1_500_000)
            drawn = Image.open(io.BytesIO(data))
            squares = math.ceil(drawn.width / 28) * math.ceil(drawn.height / 28)
            self.assertEqual((drawn.format, drawn.mode), ("JPEG", "L"))
            self.assertLessEqual(max(drawn.size), 2576)
            self.assertLessEqual(squares, 4784)
            self.assertTrue(squares > 4600 or max(drawn.size) > 2520, (width, height, drawn.size))

    def test_a_noisy_scan_fits_the_shelfs_byte_limit(self) -> None:
        doc = pymupdf.open()
        width, height = 2576, 1456
        page = doc.new_page(width=width, height=height)
        # A black-and-white scan with a fine, irregular dot pattern is hard to compress.
        pixels = random.Random(42).randbytes(width * height).translate(bytes([0, 255]) * 128)
        page.insert_image(page.rect, pixmap=pymupdf.Pixmap(pymupdf.csGRAY, width, height, pixels, False))
        data = picture(page)
        self.assertLessEqual(len(data), 1_500_000)
        self.assertEqual(Image.open(io.BytesIO(data)).format, "JPEG")

    def test_the_shelf_gets_its_facts(self) -> None:
        facts = {key: self.about[key] for key in ("title", "lang", "pages", "offset")}
        self.assertEqual(facts, {"title": "The Keeper's Book", "lang": "en", "pages": 8, "offset": 0})

    def test_chapters_follow_the_headings(self) -> None:
        titles = [title for level, title, *_ in self.about["toc"] if level == 1]
        self.assertEqual(titles, ["The Keeper's Book", "Chapter 1 Boats", "Chapter 2 Lights", "Chapter 3 Water"])

    def test_what_belongs_to_the_page_is_gone(self) -> None:
        text = [strip(row) for row in self.rows]
        self.assertEqual(sum("The Keeper's Book" in row for row in text), 1)
        self.assertFalse([row for row in text if re.fullmatch(r"\d+", row)], "page numbers")

    def test_a_paragraph_over_two_pages_is_one(self) -> None:
        self.assertIn('Another keeper won<a class="pg" data-p="4"></a>derful end.</p>', self.row("Another"))

    def test_a_note_is_led_to_from_its_number(self) -> None:
        (note,) = re.findall(r'<a href="#(b\d+)">1</a>', self.row("The lamp"))
        self.assertIn(f'<p class="fn" id="{note}"', self.row("It still does."))
        self.assertIn("<i>window</i> &amp; the river", self.row("The lamp"))

    def test_lists_code_and_tables_keep_their_form(self) -> None:
        nested = r"<ul><li [^>]*>the first boat<ol type=\"1\"><li value=\"1\" [^>]*>the mast</li></ol></li><li "
        self.assertRegex(self.row("the first boat"), nested)
        self.assertIn("<code>    if on:\n        return a &lt; b</code>", self.row("return a"))
        self.assertIn("One light<br>Two lights<br>No light", self.row("One light"))
        table = self.row("Heron")
        self.assertIn("<tr><td>Heron</td><td>2</td></tr>", table)
        self.assertIn("<figcaption>Table 1: The boats.</figcaption>", table)

    def test_a_picture_is_cut_whole_where_the_model_was_a_little_off(self) -> None:
        self.assertIn("<figcaption>Figure 1: The river at night.</figcaption>", self.row("The river at night"))
        shown = next(p for p in self.book.pictures if p.page == 7)
        self.assertTrue(pymupdf.Rect(shown.box).contains(scans.FIGURE), shown.box)
        self.assertLess(shown.box[3] - shown.box[1], scans.FIGURE.height + 25)

    def test_a_page_nobody_could_read_is_shown(self) -> None:
        shown = [p for p in self.book.pictures if p.page == 8]
        self.assertEqual([p.box for p in shown], [(0, 0, books.WIDTH, books.HEIGHT)])
        self.assertIn(f"f/{shown[0].name}", self.rows[-1])


class Words(unittest.TestCase):
    """The model's words are a stranger's."""

    def test_only_four_tags_pass_and_all_are_closed(self) -> None:
        for said, shown in (
            ("a <b>bold</b> x<sup>2</sup>", "a <b>bold</b> x<sup>2</sup>"),
            ("<b>open", "<b>open</b>"),
            ("<b>a <i>b</b> c</i>", "<b>a <i>b</i></b> c"),
            ("shut</b>", "shut"),
            ('<img src=x onerror="run()"> a < b', '&lt;img src=x onerror="run()"&gt; a &lt; b'),
            ("<b onclick=run()>x</b>", "&lt;b onclick=run()&gt;x"),
        ):
            self.assertEqual(markup(said), shown)

    def test_lines_the_page_cut_are_put_together(self) -> None:
        doc = pymupdf.open()
        doc.new_page()
        lines = "The lamp stood by the window and the river ran be-\nlow it all night long while the keeper wrote it"
        chinese = "灯立在窗边河水整夜在下面流着守灯的人把每条船都记了\n下来直到早晨。"
        for said, shown in ((lines, "ran below it all"), (chinese, "都记了下来直到")):
            page = scans.pb.PageReading(blocks=[scans.block(Kind.TEXT, said)])
            book = convert_scan(doc, lambda _, page=page: page)
            self.assertIn(shown, book.blocks[0].html)

    def test_a_page_does_not_end_with_the_next_one_from_memory(self) -> None:
        opening = "有年代，歪歪斜斜的每葉上都寫着幾個字。我橫豎睡不着，仔細看了半夜，纔看出字來。"
        recited = opening.replace("纔", "才").replace("葉", "頁")
        for ends, begins, kept in (
            (["翻開歷史一查，這歷史沒" + recited], opening, "翻開歷史一查，這歷史沒"),
            (["翻開歷史一查，這歷史沒" + recited[:19], recited[19:]], opening, "翻開歷史一查，這歷史沒"),
            (["The keeper won"], "derful boats", "The keeper won"),
            (["The keeper wonderful boats came by at n"], "derful boats came by at night.", "The keeper won-"),
            (["Row on, row on, my boat."], "Row on, row on, my boat.", "Row on, row on, my boat."),
            (
                ["They sang. Row on, row on, my boat."],
                "Row on, row on, my boat.",
                "They sang. Row on, row on, my boat.",
            ),
        ):
            pages = [pb.PageReading(blocks=[scans.block(Kind.TEXT, t) for t in page]) for page in (ends, [begins])]
            doc = pymupdf.open()
            doc.new_page()
            doc.new_page()
            book = convert_scan(doc, lambda number, pages=pages: pages[number - 1])
            said = "".join(strip(b.html) for b in book.blocks)
            self.assertEqual(re.sub(r"[-\s]", "", said), re.sub(r"[-\s]", "", kept + begins))


if __name__ == "__main__":
    unittest.main()
