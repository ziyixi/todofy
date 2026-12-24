# Small faults of the reader and the converter found by looking at the live books

Branch: claude/project-thread-343wsu
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## What was wrong

A second look at the live reader after `2026-12-24-book-contents.md` found:

- The page named under the finger on the progress line and the one shown after letting go differed by one now and then.
- A note of three lines was cut after two, with the rest of the column empty: the caption that opens the next figure tied
  that figure to the note.
- The pages before the first title were called "Front matter" although the contents had a name for them.
- The first and last pages of a paper in two columns mixed the columns line by line; in its references, set in two sizes a
  hair apart, neighbouring lines ran into each other.

## Changes

- The reader finds the exact place of a letter, and opens the page that was named when that place stands on another.
- `break-before: avoid` only where a caption follows its picture.
- `survey.py` finds the strips between the columns of the whole book, and `columns.py` uses them on a page that does not
  show them by itself. A word space over a gutter does not cut a line that runs over both columns. Sizes a hair apart are
  one small print. The bold "end while" of an algorithm is no title.
- `EDITION` is 2: the books with a text are converted again by themselves. In a paper of two columns the blocks get other
  numbers; places go by the letter and marks by their words.

## Evidence

- Nine public PDFs before and after: the four in one column, the 770-page manual among them, byte for byte the same.
  Paragraphs that break off in four papers of two columns: 328 before, 167 after. No letters lost but for some 50 on a
  page of formulas, which are in a formula's picture and its search words now.
- Chromium at 1440 and 390 px, two books, 24 drags each: the page named was the page shown.

## After release

Both books of the shelf get a new revision by themselves. Nothing is to be pressed.
