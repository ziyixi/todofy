# Formulas of a scanned page shown in the wrong place

Branch: claude/project-thread-rvq9co
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The model reads the words of a formula well, but about one box in twenty is that of the piece before: in a scanned
  book of 281 pages with 753 formulas some 40 were shown as the picture of another one or of a line of text, and one as
  a speck of dust. `books_convert/place.py` now deals the rows of a page out to all its pieces in their order, for the
  least difference between the letters read and the ink printed, and `scan.py` cuts a piece where its rows are when the
  model's box is elsewhere. A page whose pieces do not follow each other down the page is cut as before.
- Tried with the true text of that book, no boxes at all: 664 of 753 formulas find their own place. With boxes, and
  those of 12 pages moved one formula back on purpose, nearly all of the moved ones were cut in the right place.
- No model is asked again: readings are kept, so a book that is converted once more costs nothing.

## After release

- Convert the scanned book on the shelf again and compare every formula's picture with its words.
