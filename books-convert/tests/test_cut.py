"""A formula or a figure is cut whole out of a scanned page, and without the lines beside it."""

import unittest

import pymupdf
from ziyixi_proto.books.convert.v1 import books_convert_service_pb as pb
from ziyixi_proto.books.convert.v1.books_convert_service_pb import PageBlock_Kind as Kind

from books_convert.cut import Ink
from books_convert.scan import convert_scan
from tests import scans

LINE = "Then the keeper finds the distance between the two boats by the rule"
# The baselines of the page: text, a formula of two lines with a fraction, text, a formula in the middle of a line.
ABOVE, FIRST, SECOND, BELOW = 100, 118, 146, 164


def page() -> pymupdf.Page:
    """A page as a scanner leaves it."""
    doc = pymupdf.open()
    drawn = doc.new_page(width=420, height=595)
    for y in (76, 88, ABOVE, BELOW, 176, 188):
        drawn.insert_text((50, y), LINE, fontsize=10)
    drawn.insert_text((150, FIRST), "y = a + b + c + d", fontsize=10)
    drawn.insert_text((163, SECOND - 6), "x + 1", fontsize=10)
    drawn.draw_line((161, SECOND - 3), (190, SECOND - 3), width=0.8)
    drawn.insert_text((163, SECOND + 6), "x - 1", fontsize=10)
    drawn.insert_text((150, SECOND), "=", fontsize=10)
    out = pymupdf.open()
    scan = out.new_page(width=420, height=595)
    scan.insert_image(scan.rect, pixmap=drawn.get_pixmap(dpi=150))
    return scan


class Cuts(unittest.TestCase):
    def setUp(self) -> None:
        self.page = page()
        self.ink = Ink(self.page)

    def test_a_formula_is_cut_without_the_lines_beside_it(self) -> None:
        # The model is off by up to half a line, and may take a line of the text for a part of the formula.
        for top, low in ((107, 155), (102, 150), (111, 160), (92, 153), (108, 167)):
            for left, right in ((140, 240), (155, 200)):
                (x0, y0, x1, y1), letters = self.ink.formula((left, top, right, low))
                with self.subTest(top=top, low=low, left=left):
                    self.assertTrue(ABOVE + 1 < y0 < FIRST - 6, y0)
                    self.assertTrue(SECOND + 5 < y1 < BELOW - 6, y1)
                    self.assertTrue(140 < x0 < 151, x0)
                    self.assertTrue(219 < x1 < 240, x1)
                    self.assertTrue(10 < letters < 50, letters)

    def test_a_formula_in_a_place_that_shows_more_than_it_says_is_set_as_its_words(self) -> None:
        def said(top: float, low: float) -> pb.PageReading:
            box = [340, round(top / 0.595), 580, round(low / 0.595)]
            return pb.PageReading(blocks=[scans.block(Kind.FORMULA, "y = a + b + c + d = (x + 1)/(x - 1)", box=box)])

        shown = convert_scan(self.page.parent, lambda _: said(107, 155))
        self.assertEqual([block.kind for block in shown.blocks], ["math"])
        wrong = convert_scan(self.page.parent, lambda _: said(66, 102))
        self.assertEqual(
            [(block.kind, block.html) for block in wrong.blocks], [("p", "y = a + b + c + d = (x + 1)/(x - 1)")]
        )
        self.assertEqual(wrong.pictures, [])

    def test_a_box_with_nothing_in_it_stays(self) -> None:
        for box in ((20.0, 400.0, 200.0, 500.0), (20.0, 100.0, 20.5, 100.2)):
            self.assertEqual(self.ink.formula(box), (box, 0))
            self.assertEqual(self.ink.figure(box), box)


if __name__ == "__main__":
    unittest.main()
