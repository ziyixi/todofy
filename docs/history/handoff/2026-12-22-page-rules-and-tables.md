# Text swallowed by tables, and tables read as text

Branch: claude/project-thread-rvq9co
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- A manual of 770 pages has a thin rule under the running head of every page, as wide as its tables. With the first rule
  of a table further down it looked like one frame, so the headings and paragraphs between them became cells, and the
  real table fell apart into lines. `survey.py` now finds the level rules that stand at one place of many pages, in the
  outer sixth of the page and with no second one a row further on, and `shapes.py` leaves them out.
- The rule above a chapter's title is no part of the table under it either (`tables.py`).
- Where tinted cells fill a table their edges are all its columns; before, an empty strip inside a wide column made
  another one. A blank printed over the border of two cells no longer joins them. A frame that holds nothing but code is
  a listing.
- In that manual 85 tables come out as tables instead of 65, and about 60 headings are headings again; a paper with
  stacked tables and algorithms comes out letter for letter as before.
- In the reader a chapter's title that follows other text, such as a title page, starts a new page
  (`books/web/src/styles/text.css`), raised and lowered letters leave the lines at one distance, and the room kept for a
  scroll bar no longer stands beside the paper as a pale strip.

## After release

- Convert the manual on the shelf again (no model is asked) and look at chapter 4 and at a table in the reader.
