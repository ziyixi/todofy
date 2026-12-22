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


def scanned(drawn: pymupdf.Page) -> pymupdf.Page:
    """A page as a scanner leaves it."""
    out = pymupdf.open()
    scan = out.new_page(width=420, height=595)
    scan.insert_image(scan.rect, pixmap=drawn.get_pixmap(dpi=150))
    return scan


def beside() -> pymupdf.Page:
    """A page where two formulas stand side by side, and one under them touches the line below it."""
    drawn = pymupdf.open().new_page(width=420, height=595)
    for y in (76, 88, ABOVE, 156, 168, 180):
        drawn.insert_text((50, y), LINE, fontsize=10)
    drawn.insert_text((80, FIRST), "y = a + b + c + d + f + g", fontsize=10)
    drawn.insert_text((250, FIRST), "x = u - v - w - s - t", fontsize=10)
    drawn.insert_text((150, 143), "z = p + q + r + s + t + u", fontsize=10)
    drawn.draw_line((153, 140), (153, 152), width=3)
    return scanned(drawn)


def page() -> pymupdf.Page:
    """A formula of two lines between two paragraphs."""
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
    return scanned(drawn)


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

    def test_a_fraction_is_cut_whole_where_the_model_saw_half_of_it(self) -> None:
        text = scans.block(Kind.TEXT, " ".join([LINE] * 3))
        first = scans.block(Kind.FORMULA, "y = a + b + c + d")
        for top, low in ((SECOND - 15, SECOND - 5), (SECOND - 1, SECOND + 8)):
            half = scans.block(Kind.FORMULA, "(x + 1)/(x - 1)", box=[380, round(top / 0.595), 480, round(low / 0.595)])
            read = pb.PageReading(blocks=[text, first, half, text])
            shown = convert_scan(self.page.parent, lambda _, read=read: read)
            with self.subTest(top=top):
                _, y0, _, y1 = shown.pictures[-1].box
                self.assertTrue(abs(y0 - SECOND + 15) < 5 and abs(y1 - SECOND - 8) < 5, (y0, y1))

    def test_lines_that_touch_are_two_rows_and_formulas_side_by_side_too(self) -> None:
        rows = Ink(beside()).rows()
        self.assertEqual(len(rows), 9)
        one, other, last, text = rows[3:7]
        self.assertGreater(other.left, one.right)
        self.assertEqual(last.low, text.top)

    def test_each_formula_is_cut_for_itself_wherever_the_model_saw_it(self) -> None:
        text = scans.block(Kind.TEXT, " ".join([LINE] * 3))
        formulas = ["y = a + b + c + d + f + g", "x = u - v - w - s - t", "z = p + q + r + s + t + u"]
        spots = [(78, 108, 185, 122), (249, 109, 329, 119), (149, 135, 253, 147)]
        boxes = [[round(x0 / 0.42), round(y0 / 0.595), round(x1 / 0.42), round(y1 / 0.595)] for x0, y0, x1, y1 in spots]
        nowhere: list[list[int]] = [[], [], []]
        # The model gives their places, that of the formula before, that of the one after, or none.
        for places in (boxes, [boxes[0], *boxes[:2]], [*boxes[1:], boxes[2]], nowhere):
            cut = [scans.block(Kind.FORMULA, words, box=box) for words, box in zip(formulas, places, strict=True)]
            shown = convert_scan(beside().parent, lambda _, cut=cut: pb.PageReading(blocks=[text, *cut, text]))
            with self.subTest(places=places):
                self.assertEqual([block.words for block in shown.blocks if block.kind == "math"], formulas)
                for picture, spot in zip(shown.pictures, spots, strict=True):
                    self.assertTrue(all(abs(a - b) < 6 for a, b in zip(picture.box, spot, strict=True)), picture.box)

    def test_a_picture_stays_where_the_model_saw_it_if_no_row_is_left_for_it(self) -> None:
        text = scans.block(Kind.TEXT, " ".join([LINE] * 3))
        lost = scans.block(Kind.PICTURE, "", box=[100, 700, 400, 800])
        shown = convert_scan(beside().parent, lambda _: pb.PageReading(blocks=[text, text, lost]))
        self.assertEqual(len(shown.pictures), 1)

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
