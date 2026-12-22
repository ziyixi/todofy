# Scanned pages read twice, and by a better model where that is not enough

Branch: claude/project-thread-rvq9co
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The cheap model made up 15 to 18 letters in 100 on a page of small vertical print of 1918, whole phrases that sound
  right; the earlier figure of 2 in 100 came from a famous novel it knows by heart. In English it once left two lines
  out, and on one page in thirteen of the old print it repeated a line until its answer was full.
- `books/worker/src/pages.ts` now has every page read twice. Where the two readings differ in more than about one letter
  in thirty (`readings.ts`), or an answer is of no use, gpt-6.1-terra reads the page: 2 wrong letters in 100 on the same
  page. A page nobody could read is still shown as its picture.
- The prompt asks for formulas in ordinary signs: two pages of ten had LaTeX inside their sentences.
- One call of `books` may cost up to 0.08 dollars (`model-router/settings/budget.json`), so the month's cap goes from 5
  to 4.5 dollars and the callers' bounds still add up to less than the total.

## After release

- Convert the two scanned books again; the pages are read anew once, for about 0.4 and 1.2 dollars. Look at pages 35,
  70, 85 and 115 of the vertical one, and at a page with formulas in its sentences.
