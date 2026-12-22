"""An invented book comes out as the text it was printed from, without what belongs to the page."""

import json
import re
import tempfile
import unittest
from pathlib import Path

from books_convert.book import Converted, convert
from books_convert.files import author_of, files, title_of
from books_convert.model import Block
from books_convert.styles import strip
from tests import books


class SmallBook(unittest.TestCase):
    """What the files of the small book hold."""

    book: Converted
    files: dict[str, bytes]
    about: dict
    rows: list[list[str]]

    @classmethod
    def setUpClass(cls) -> None:
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        path = Path(folder.name) / "book.pdf"
        books.small_book(path)
        cls.book = convert(path)
        cls.files = {file.path: file.body for file in files(path, cls.book)}
        cls.about = json.loads(cls.files["book.json"])
        cls.rows = [json.loads(cls.files[chapter["f"]]) for chapter in cls.about["chapters"]]

    def test_the_shelf_gets_its_facts(self) -> None:
        facts = {key: self.about[key] for key in ("title", "author", "lang", "pages", "offset")}
        self.assertEqual(
            facts, {"title": "The Keeper's Book", "author": "A. Keeper", "lang": "en", "pages": 8, "offset": 0}
        )
        self.assertEqual(self.about["n"], sum(chapter["n"] for chapter in self.about["chapters"]))

    def test_chapters_follow_the_outline(self) -> None:
        self.assertEqual([chapter["t"] for chapter in self.about["chapters"]], ["1 Boats", "2 Lights", "3 Water"])
        starts = [(level, title, page) for level, title, _, _, page, _ in self.about["toc"] if level == 1]
        self.assertEqual(starts, [(1, "1 Boats", 3), (1, "2 Lights", 5), (1, "3 Water", 7)])

    def test_no_word_is_lost(self) -> None:
        self.assertEqual(self.book.lost, {})

    def test_what_belongs_to_the_page_is_gone(self) -> None:
        text = [strip(row) for rows in self.rows for row in rows]
        self.assertEqual(text.count("The Keeper's Book"), 1, "the title stays, the running heads go")
        self.assertFalse([row for row in text if re.fullmatch(r"\d+", row)], "page numbers")
        self.assertNotIn("Contents", text, "the outline says it")

    def test_a_paragraph_over_two_pages_is_one(self) -> None:
        cut = next(row for row in self.rows[0] if "Another" in row)
        self.assertTrue(cut.endswith('with a won<a class="pg" data-p="4"></a>derful end.</p>'))
        self.assertIn("wonderful", strip(cut))

    def test_lists_code_tables_and_figures_keep_their_form(self) -> None:
        self.assertRegex(self.rows[0][-1], r"^<ul><li [^>]*>the first boat</li><li [^>]*>the second boat</li></ul>$")
        code = next(row for row in self.rows[1] if row.startswith("<pre"))
        self.assertIn("def light(on):\n    if on:\n        return 1", strip(code))
        table = next(row for row in self.rows[1] if 'class="tb"' in row)
        self.assertEqual(table.count("<th>"), 2)
        self.assertIn("<tr><td>Heron</td><td>2</td></tr>", table)
        figure = next(row for row in self.rows[2] if "<img" in row)
        self.assertIn("<figcaption>Figure 1: The river at night.</figcaption>", figure)
        (name,) = re.findall(r'src="(f/[^"]+)"', figure)
        self.assertEqual(self.files[name][8:12], b"WEBP")

    def test_every_page_and_paragraph_can_be_found(self) -> None:
        self.assertTrue(all(f"p/{page}.webp" in self.files for page in range(1, 9)))
        found = json.loads(self.files["find.json"])
        self.assertEqual([row[3] for row in found if "wonderful" in row[3]].__len__(), 1)


class RuledTitles(unittest.TestCase):
    """A rule above a chapter's title is an ornament, also when it is as wide as the table below."""

    def test_the_title_and_the_caption_stay_out_of_the_table(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "book.pdf"
            books.ruled_titles(path)
            written = convert(path).written
        self.assertEqual([title for _, title, *_ in written.contents], ["The Keeper's Book", "1 Boats", "2 Lamps"])
        tables = [row for chapter in written.chapters for row in chapter.rows if 'class="tb"' in row]
        self.assertEqual([table.count("<tr>") for table in tables], [3, 3])
        self.assertIn("<figcaption>Table 1: The boats.</figcaption>", tables[0])


class RuledPages(unittest.TestCase):
    """What stands between the rule under the running head and a table of the same width is no table."""

    rows: list[str]
    tables: list[str]

    @classmethod
    def setUpClass(cls) -> None:
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "book.pdf"
            books.ruled_pages(path)
            cls.rows = [row for chapter in convert(path).written.chapters for row in chapter.rows]
        cls.tables = [row for row in cls.rows if 'class="tb"' in row]

    def test_the_text_above_a_table_stays_text(self) -> None:
        self.assertEqual([table.count("<tr>") for table in self.tables], [3] * 6 + [8])
        self.assertEqual(sum(row.startswith("<p") and "the window and the river" in row for row in self.rows), 6)

    def test_a_listing_between_rules_is_code(self) -> None:
        listings = [row for row in self.rows if row.startswith("<pre")]
        self.assertEqual(len(listings), 1)
        self.assertIn("light(boats);", listings[0])

    def test_tinted_cells_are_the_columns(self) -> None:
        self.assertIn("<tr><td>Oar</td><td>1</td></tr>", self.tables[-1])
        self.assertIn("<tr><td>Rope of hemp</td><td>3</td></tr>", self.tables[-1])


class Catalogue(unittest.TestCase):
    """Rules at one place of every page may also be a table's."""

    def test_a_table_at_the_top_of_every_page_keeps_its_head(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "book.pdf"
            books.catalogue(path)
            rows = [row for chapter in convert(path).written.chapters for row in chapter.rows]
        tables = [row for row in rows if 'class="tb"' in row]
        self.assertEqual([table.count("<th>") for table in tables], [2] * 6)


class Facts(unittest.TestCase):
    """What a file says of itself is not always about the book."""

    def test_what_programs_leave_is_no_author(self) -> None:
        book = Converted.__new__(Converted)
        for said, author in (
            ("W:CAR:MP:FP", ""),
            ("Administrator", ""),
            ("A. B. Keeper", "A. B. Keeper"),
            ("李四", "李四"),
        ):
            book.author = said
            self.assertEqual(author_of(book), author, said)

    def test_a_chapter_is_not_the_book(self) -> None:
        book = Converted.__new__(Converted)
        for heads, title in (
            (["Chapter 1 The Lamp"], ""),
            (["Contents", "1 Boats", "The Keeper's Book"], "The Keeper's Book"),
            (["第一章 灯", "目录"], ""),
            (["红楼梦", "第一回 甄士隐梦幻识通灵"], "红楼梦"),
            (["1984", "Part One"], "1984"),
            (["2001: A Space Odyssey"], "2001: A Space Odyssey"),
        ):
            book.title = "main.tex"
            book.blocks = [Block("h", 1, 0, html=head, size=20 - at) for at, head in enumerate(heads)]
            self.assertEqual(title_of(book), title, heads)


if __name__ == "__main__":
    unittest.main()
