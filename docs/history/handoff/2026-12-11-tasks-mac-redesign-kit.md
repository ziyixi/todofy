# Tasks Mac redesign, step 1: own controls, task details, date panel, task menu

Branch: claude/project-thread-pidcuk
Status: in-progress
Updated: 2026-12-11

## Done

- `tasks/mac/Sources/TasksApp/Views/Kit/`: the app's own controls (buttons, segmented, switch, select, text and
  number fields, chips, progress, loading), a glass popup layer with nested popups and a confirm dialog, the
  right-click catcher, and a Markdown renderer for task descriptions.
- Task details: header with breadcrumb and an ellipsis menu, rendered description with an edit toggle, one property
  row per field, folded Planning, steps and subtasks with progress, dependencies; quick edit uses the same fields.
- Date panel (typed date, quick dates, Sunday-first month grid, time presets, repeat editor) replaces the stock date
  picker; it scrolls in short windows.
- Task menu (date and priority strips, edit, details, deadline, complete, move to with a submenu, duplicate, copy
  link, go to project, select, delete with a confirm) replaces the context menu and the chooser sheet.
- Window classes: ≥ 520 pt of list beside a 404 pt details panel → side by side, otherwise details float over the
  list; under 900 pt the sidebar becomes an icon rail. Hidden title bar with a drag strip.
- Rule MAC-CONTROLS (`tasks/mac/scripts/check_native_controls.py`, ledger `tasks/mac/native_controls_baseline.json`):
  stock controls in the app's views may only fall; 201 → 119 after this step.
- Parity feature `task.description.markdown` (web already rendered it).

## Remaining

- Step 2: Plan and Focus. Step 3: Goals, Mail, GTD. Step 4: labels and filters, settings, weekly review, menu bar
  window, dark mode. Each step lowers the MAC-CONTROLS ledger.
