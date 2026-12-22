# Formulas of scanned books cut whole, and pictures on the page's own paper

Branch: claude/project-thread-rvq9co
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- A chapter's paper now lies under all its pages. It covered only the first one, so from the second page on every figure
  and formula stood on a white box instead of blending with the paper.
- One formula in four of a scanned book had half a line of the text beside it in its picture, and a few showed another
  place of the page. `books_convert/cut.py` settles the model's box by the page's ink: it leaves out running text,
  takes a line whole, and counts the letters it shows; a formula that says far fewer is set as its words. Tried on the
  boxes of 31 live pages, 137 formulas.
- A page of small paper is drawn 1,240 pixels wide like any other; it was 576 and blurred on a phone. `FORMAT` is 2.

## After release

- Convert the two scanned books again (their pages are read anew once, for the prompt changed the same day) and look at
  a page with formulas.
