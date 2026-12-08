# Tasks: phone swipe and long-press menu

Branch: claude/project-thread-4ajsj3
Status: merged
Archived: 2026-12-08

## Done

- Owner 2026-12-08: build the comparison's recommendations; phone gestures are item 9.
- `useRowSwipe`: touch pointers only; a mostly sideways move past 12 px claims the gesture (vertical goes to
  scrolling), the row follows the finger up to 120 px, a release past 80 px acts and the click that ends a swipe is
  swallowed. `TaskRow`: right completes or reopens, left opens the Date chooser at the lift point; a hint behind the
  row shows the action and turns solid when it will act.
- Touch drags start only on `.drag-handle`/`.child-drag` (delay 120 ms), so a still long press is left to the
  row's Base UI context menu, which already opens after 500 ms on touch. Before, a long press started a drag at
  250 ms and then also opened the menu. Phones now show the row handle (it was hidden below 760 px).

## Evidence

- Local: web tsc, eslint, all unit tests (new `useRowSwipe` tests) and Playwright `task-touch` (new target: CDP
  touch events at 390 px for swipe right, swipe left, short swipe, long press, handle drag), plus `task-row-drag`,
  `task-tree`, `task-menus`, `task-quick-edit`, `upcoming-board`, `task-undo`, `tasks`, `pwa-launch` with synthetic
  tasks. Branch CI is the acceptance gate.

## After release

- On the phone: swipe a task right to complete it, and long-press a task for its menu.
