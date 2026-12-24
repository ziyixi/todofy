# Contents, page numbers and a progress line on every page of a book

Branch: claude/project-thread-343wsu
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## What was wrong

The owner found no contents and no way to a page of a book. The reader had both, but only in the bars that open with a
press in the middle of the page, and nothing on the page said so. The contents also held every heading the conversion
found, so that a manual with an outline of its own got hundreds of lines too many ("Note", "Python", the title page).

## Changes

- `books-convert`: the contents are the PDF's own outline, each entry led to its block; the headings found only where
  there is no outline, or below one that names chapters only (`contents.py`). Text, blocks and letters are unchanged, so
  places and marks stay.
- `ClaimBookRequest.edition`: the first claim of a converter with a higher edition puts every converted book back in the
  queue, except those whose pages a model read. The old text stays readable meanwhile.
- The reader: a row over the text (shelf, contents, menu) and one under it (page number, progress line, original page).
  The page number opens a field for another one. A page jump lands where the page begins, also inside a paragraph, a list,
  code or a table, and the number shown is the one asked for.
- Now and then the contents marked the section before the one the reader had gone to; they go by the block now.
- A jump to a chapter that does not load, or that a later jump overtakes, leaves the reader where they are.
- What a converter leaves in an empty shelf by asking for work is no reason to refuse a second copy that comes late.

## Evidence

- Two public PDFs converted before and after: rows, search rows and chapters byte for byte the same; 1000 of 1000 and 24
  of 24 outline entries have a place, against 1343 and 22 lines before.
- Those two books in Chromium at 1440, 820 and 390 px: 40 page numbers each landed on the page asked for; the line, the
  contents and the way back; no serious axe finding on the page, the contents, the field and the original.
- `//books:check`, `//books-convert:check`, `//proto:check`.

## After release

The Worker goes out first (`after` in `books-convert/app.toml`). When the new converter asks for work, the books with a text
show 正在转换 for a minute or two and then a new revision. Nothing is to be pressed.
