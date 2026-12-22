# Use every app like its owner, and fix what breaks

Branch: claude/project-thread-0ckcg7
Status: in-progress
Updated: 2026-12-22
Area: ui-kit, ui-charts, ui-dom, storage

## Done

- Toasts are readable and can be pressed while a window is open: the region stands in the open dialog, in the top layer
  (`packages/ui-kit/src/above.ts`), for the React kit and for `ui-dom`.
- The column under the pointer lights up no more than the plot, and a long value in a detail row wraps.

## Remaining

- Fourteen lists of findings from using the apps with invented data; the clear faults are fixed on this branch, app by app.
- After the merge: open the changed pages at phone width and look for a page that scrolls sideways.
