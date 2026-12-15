# Tasks web and Mac kept in step, screen by screen

Branch: claude/project-thread-qn3274
Status: in-progress
Updated: 2026-12-15
Area: tasks

## Done

- New rule TASKS-UI-PARITY (`tools/rules/rules.toml`, `//tasks/parity:check`), beside the feature rule TASKS-PARITY:
  - `tasks/parity/ui.toml` lists 11 screens with the files that draw each one in the web app (with planning-ui) and
    in the Mac app; every source file of both clients is in a screen, `[only]` or `[shared]`.
  - `tasks/parity/ui_lock.json` keeps each side's fingerprint (whitespace folded). One client's side changed alone
    fails until the other follows, or `check_ui.py --write-lock --screen <id> --why '…'` records why.
  - Each screen lists its elements (66 now); both clients mark the code with `ui: <screen>/<element>`. Elements the
    web does not draw yet are todos in `ui_todo_baseline.json` (ledger, only shrinks): 35 found by the audit, 23 left.
  - `tasks/parity/fixtures/ui.json`: notice times, dialog sizes, task menu order, details rows, date panel times,
    date tones, 24-hour clock. Web `src/ui-spec.ts` + `ui-spec.test.ts`; Mac `TasksKit/UiSpec.swift` +
    `UiSpecTests`. The Mac's notice timer, details dialog size, row and date panel colours and time presets read it.
  - How to work with it: `tasks/parity/README.md`; self-test `check_ui_test.py`.
- Web caught up with the Mac (first batch): task menu (captions, date strip order with No date, Open details,
  deadline with its value or Add deadline…, Go to project after Copy link), list header (Display menu with Show
  completed tasks and Sort by; subtitle with the open task count), row dates in their tone with 24-hour times, labels
  on the metadata line, red Overdue headings, sidebar project dots, the delete confirmation's wording, Labels &
  filters with Filters first and counts. Browser specs updated for the new names.

## To do

- Merge after PR 706 (same area; this branch is based on it). Then the Mac release through the Tasks Mac workflow.
- Later batches, each lowering `ui_todo_baseline.json`: task details, new task and step dialogs, date panel time and
  repeat (task.details, date.panel); Plan and Focus, the small timer (plan, focus); Goals, Mail, GTD.

## Checks before merge

- `python3 tasks/parity/check_ui.py`, `python3 tasks/parity/check_ui_test.py`, `python3 tasks/parity/check_features.py --root .`
- Web unit tests (vitest) and the browser specs in CI; Mac TasksKitTests (UiSpecTests) on the macOS runner.
