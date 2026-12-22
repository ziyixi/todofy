# Newsletter: remove the chart pictures

Branch: claude/project-thread-upz0os
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The engine no longer draws PNG charts: `charts.py`, its font layer in the image, its font in the tests and Pillow as
  an engine dependency are gone, and so is `python_image`'s `layers`, which only carried the font. Since the new layout
  each story's chart is an HTML table measured by `figures.py`.
- An email layout may not hold any image, and it is checked against one context only: the one with a chart per story.
- The notes archive and Notion now keep each story's chart as text beside the story. Since the new layout they had lost
  it, because they only knew the one shared picture.

## Kept on purpose

- Issues before 2026-12-22 have one frozen PNG in their email. The mail adapters, the console, `preview_html` and the
  archive still read it; nothing draws it again.
- `pillow` stays in the root lock file for the book converter.

## Merge order

None.

## Check

- The issue of 2026-12-23 is sent once, and its archived note shows a chart's title and numbers under its story.
