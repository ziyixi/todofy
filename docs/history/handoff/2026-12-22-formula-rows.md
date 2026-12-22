# The last formulas shown in the wrong place, and pictures that failed once

Branch: claude/project-thread-rvq9co
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- After `2026-12-22-formula-places.md` every formula picture of the scanned book was looked at: 7 of 787 still showed
  something else, and a dozen had a line too much. Three causes, all in how a page's ink becomes rows: lines that touch
  were one row, formulas side by side were one row, and a page was called unfit for dealing out although it was dealt
  right. `cut.py` parts lines that touch at their thinnest and gives formulas side by side a row each; `scan.py` leaves
  the model's place only where another piece stands in it.
- Measured on 511 formulas whose true place is known: with the model's places as they should be 8 are cut elsewhere
  (before 10), without any place 20 (46), with places that slipped by one piece 13 and 9 (89 and 87), and none is shown
  as its words any more. All 22 figures tried are cut as before.
- One picture answered 503 for some 40 seconds because R2 failed, and a browser never asks again for a picture. The
  Worker reads a converted file a second time, the page asks for a picture again after 2, 8 and 30 seconds, and a
  chapter or a kept book survives a failed answer too (`books/web/src/again.ts`).

## After release

- Convert the scanned book on the shelf again (nothing is read anew, so it is free) and look at its formulas.
