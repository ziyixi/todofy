# Tasks Mac redesign, step 4: settings, labels and filters, weekly review, menu bar window, dark mode

Branch: claude/project-thread-pidcuk
Status: in-progress
Updated: 2026-12-12

## Done

- Popups and dialogs open in the window the user works in: each window (main, Settings, the menu bar window) has its
  own overlay layer; the main window's is the fallback.
- `KitModal` (centred glass panel over a scrim) replaces the two remaining sheets: the project, label and filter editor
  and the sign-in setup.
- Settings: underlined tabs (General, Account, Updates), grouped rows in paper cards with the app's switches and selects;
  browser sign-in opens in its own small window.
- Labels and filters: grouped lists with hover actions; the editor uses the app's fields, colour select and switches.
- Weekly review and the menu bar window (gear menu, quick add chips, Add button, timer bar) use the app's controls.
- MAC-CONTROLS ledger 44 → 0.

## Remaining

- Compile on the Mac, snapshot all sizes plus `TASKS_SNAPSHOT_APPEARANCE=dark`, fix hard-coded colours.
- Check the menu bar window popups in the real app.
