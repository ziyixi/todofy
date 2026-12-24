"""The contents a reader sees: the file's own table where it is one, else the headings of the pages."""

import unittest

from books_convert.contents import contents
from books_convert.flow import Outline
from books_convert.model import Block


def _blocks(*said: tuple[str, int, str, int]) -> list[Block]:
    """Blocks from kind, page, words and level; block n stands in chapter 0 behind n * 10 letters."""
    out = [Block(kind, page, 0, html=words, level=level) for kind, page, words, level in said]
    for n, block in enumerate(out):
        block.ident = f"b{n}"
    return out


PAGES = _blocks(
    ("h", 1, "The Keeper's Book", 1),
    ("p", 1, "Abstract. A lamp and a river.", 0),
    ("h", 2, "Chapter 1. <i>Boats</i>", 1),
    ("h", 2, "Note", 3),
    ("p", 2, "The first boat.", 0),
    ("h", 3, "Note", 3),
    ("p", 3, "x + y 1.2 Oars", 0),
    ("h", 5, "2 Lights", 1),
    ("p", 5, "A light.", 0),
    ("h", 5, "Note", 3),
    ("h", 5, "Note", 3),
)
WHERE = {block.ident: (0, 10 * n) for n, block in enumerate(PAGES)}


def _shown(entries: dict[int, list[tuple[int, str]]]) -> list[tuple[int, str, str]]:
    return [(level, title, ident) for level, title, _, ident, _, _ in contents(PAGES, Outline(entries), WHERE)]


class Contents(unittest.TestCase):
    """Which entries there are, what they are called and where they lead."""

    def test_the_files_own_table_leaves_the_other_headings_out(self) -> None:
        shown = _shown(
            {1: [(1, "Abstract")], 2: [(1, "Boats"), (2, "1.1 A Drawn Title")], 3: [(2, "Oars")], 4: [(1, "Lights")]}
        )
        self.assertEqual(
            shown,
            [
                (1, "Abstract", "b1"),
                (1, "Chapter 1. Boats", "b2"),
                # The page does not say it: it leads to what was found on the page before.
                (2, "1.1 A Drawn Title", "b2"),
                (2, "Oars", "b6"),
                # The file is a page off, as the first page of a chapter often is.
                (1, "2 Lights", "b7"),
            ],
        )

    def test_a_title_printed_twice_is_two_places(self) -> None:
        shown = _shown({2: [(1, "Boats")], 5: [(1, "Lights"), (2, "Note"), (2, "Note")]})
        self.assertEqual([ident for _, _, ident in shown], ["b2", "b7", "b9", "b10"])

    def test_a_table_of_chapters_only_keeps_the_headings_between_them(self) -> None:
        shown = _shown({1: [(1, "The Keeper's Book")], 2: [(1, "Boats")], 5: [(1, "Lights")]})
        self.assertEqual(
            shown[:5],
            [
                (1, "The Keeper's Book", "b0"),
                (1, "Chapter 1. Boats", "b2"),
                (3, "Note", "b3"),
                (3, "Note", "b5"),
                (1, "2 Lights", "b7"),
            ],
        )

    def test_a_title_no_page_says_takes_no_heading_away(self) -> None:
        shown = _shown({1: [(1, "The Keeper's Book")], 2: [(1, "Boats")], 5: [(1, "Part Three")]})
        self.assertEqual(shown[4:6], [(1, "Part Three", "b7"), (2, "2 Lights", "b7")])

    def test_the_longer_name_stays(self) -> None:
        shown = _shown({2: [(1, "Boats")], 3: [(2, "* * *")], 5: [(1, "Chapter 2. Lights"), (2, "* * *")]})
        self.assertEqual([title for _, title, _ in shown], ["Chapter 1. Boats", "* * *", "Chapter 2. Lights", "* * *"])

    def test_the_entrys_own_page_comes_before_the_next(self) -> None:
        text = _blocks(
            ("h", 1, "1 Boats", 1),
            ("p", 2, "1.1. Lights. The lamp stood on the pier.", 0),
            ("h", 3, "2 Lights", 1),
        )
        outline = Outline({1: [(1, "1 Boats")], 2: [(2, "1.1 Lights")], 3: [(1, "2 Lights")]})
        shown = contents(text, outline, {block.ident: (0, 0) for block in text})
        self.assertEqual(
            [entry[1:4:2] for entry in shown], [("1 Boats", "b0"), ("1.1 Lights", "b1"), ("2 Lights", "b2")]
        )

    def test_what_is_no_table_gives_way_to_the_headings(self) -> None:
        found = [title for _, title, _ in _shown({})]
        self.assertEqual(found[:3], ["The Keeper's Book", "Chapter 1. Boats", "Note"])
        for entries in ({1: [(1, "Cover")], 2: [(1, "Text")]}, {n: [(1, f"Scan {n}")] for n in range(1, 6)}):
            self.assertEqual([title for _, title, _ in _shown(entries)], found)

    def test_titles_drawn_as_pictures_are_better_than_none(self) -> None:
        text = _blocks(*(("p", page, "A lamp.", 0) for page in (1, 2, 3)))
        outline = Outline({page: [(1, f"第{page}章")] for page in (1, 2, 3)})
        shown = contents(text, outline, {block.ident: (0, 0) for block in text})
        self.assertEqual([entry[1] for entry in shown], ["第1章", "第2章", "第3章"])
        self.assertEqual([entry[3] for entry in shown], ["b0", "b1", "b2"])

    def test_a_page_that_is_not_in_the_book_has_no_entry(self) -> None:
        shown = _shown({2: [(1, "Boats")], 3: [(2, "Oars")], 5: [(1, "Lights")], 9: [(1, "Index")]})
        self.assertEqual([title for _, title, _ in shown], ["Chapter 1. Boats", "Oars", "2 Lights"])


if __name__ == "__main__":
    unittest.main()
