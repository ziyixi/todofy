# Tasks: the last one-sided dialogs, and one type scale for web and Mac

Branch: claude/project-thread-3wxfzh
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: tasks

## Done

- The seven surfaces only one client opened are gone from the todo list (`tasks/parity/surfaces_todo_baseline.json`
  is empty). The Mac follows the web: Move to is the project list as a select list (`KitOptionList.replace`), not a
  submenu; the selection bar is the web's (Select all, Complete, Date and Deadline panels, Priority, Add label and Move
  to selects, Duplicate, Delete, ✕); Plan cards have Complete and Start instead of their own menus; Goals records
  progress in a dialog (`ProgressEditorPanel`, scene `progress.editor`); Focus rows show logged time and open the time
  records popover (`FocusRecordsPanel`, scene `focus.entries`). Mail's summary by link stays web-only (`only`).
- One type scale: `tasks/parity/fixtures/ui.json` `type` lists each shared text role's size. The web's page root is
  the browser's 16 px again (Tasks' 14 px moved to `body`), so the component kit's rem sizes are its own and equal
  the Mac kit's (buttons 13/12, segments 12.5, menus 13) instead of 12.5 % smaller. The web declares `--type-<role>` in
  `styles.css` and its CSS uses them (page titles are 25 everywhere: Plan was 26, Goals 30; a key result's title 22);
  the Mac draws `Font.type(.role)` (TasksKit `TypeRole`). Mac fixes: sidebar 15/13 pt with 40 pt rows and a 12 pt
  heading, details description and values 15, a step's title 20 (was 24).
- Tests: web `ui-spec.test.ts` holds the root, the body, the `--type-*` declarations and the kit tokens to the fixture
  and finds each role used; Mac `UiSpecTests.testTypeRoles` holds `TypeRole` to it and finds each role drawn.

## To do

- Merge after `CI gate` and the Tasks Mac app workflow are green; the Mac run measures every scene and runs UiSpecTests.
