"""A formula or a figure is cut whole out of a scanned page, and without the lines beside it."""

import unittest

import pymupdf
from ziyixi_proto.books.convert.v1 import books_convert_service_pb as pb
from ziyixi_proto.books.convert.v1.books_convert_service_pb import PageBlock_Kind as Kind

from books_convert.cut import Ink
from books_convert.place import Piece, Row, deal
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
    drawn.insert_text((50, SECOND), "or,", fontsize=10)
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

    def test_a_formula_the_model_saw_in_the_place_of_another_is_cut_where_it_stands(self) -> None:
        text = [scans.block(Kind.TEXT, " ".join([LINE] * lines)) for lines in (3, 3)]
        formulas = ["y = a + b + c + d", "= (x + 1)/(x - 1)"]

        def said(*places: tuple[float, float]) -> pb.PageReading:
            boxes = [[340, round(top / 0.595), 580, round(low / 0.595)] for top, low in places]
            cut = [scans.block(Kind.FORMULA, words, box=box) for words, box in zip(formulas, boxes, strict=True)]
            # The model reads a word that stands before a formula as a line of its own.
            return pb.PageReading(blocks=[text[0], cut[0], scans.block(Kind.TEXT, "or,"), cut[1], text[1]])

        first, second = (FIRST - 9, FIRST + 3), (SECOND - 15, SECOND + 8)
        for places in ((first, second), (first, first), (second, second), ((92, 101), first)):
            with self.subTest(places=places):
                shown = convert_scan(self.page.parent, lambda _, places=places: said(*places))
                boxes = [picture.box for picture in shown.pictures]
                self.assertEqual([block.words for block in shown.blocks if block.kind == "math"], formulas)
                for (x0, y0, _, y1), (top, low) in zip(boxes, (first, second), strict=True):
                    self.assertTrue(abs(y0 - top) < 5 and abs(y1 - low) < 5, (y0, y1))
                    self.assertGreater(x0, 140)

    def test_rows_are_dealt_out_only_where_the_pieces_fill_the_page(self) -> None:
        rows = [Row(20 * n, 20 * n + 10, 500) for n in range(10)]
        self.assertEqual(deal(rows, [Piece(100), Piece(250), Piece(150)], 10), [(0, 2), (2, 7), (7, 10)])
        self.assertIsNone(deal(rows, [Piece(30), Piece(70)], 10))

    def test_a_box_with_nothing_in_it_stays(self) -> None:
        for box in ((20.0, 400.0, 200.0, 500.0), (20.0, 100.0, 20.5, 100.2)):
            self.assertEqual(self.ink.formula(box), (box, 0))
            self.assertEqual(self.ink.figure(box), box)


if __name__ == "__main__":
    unittest.main()
