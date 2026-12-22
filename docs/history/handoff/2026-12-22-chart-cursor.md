# Shared charts: columns under the zero line, and a line to drag

Branch: claude/project-thread-3kil1e
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

`columns` in `packages/ui-charts` can hang series under the zero line (`down`) and take a `cursor`: a line that a pointer,
a finger or the arrow keys drag from column to column, telling the page at every column on the way. A repaint of the page
does not end a drag. The component site's 图表 page shows both.

## Evidence

The package's and the component site's types, lint, unit and browser tests pass locally.

## After release

The component site's 图表 page has the example, and its line can be dragged with a finger.
