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
    web does not draw yet are todos in `ui_todo_baseline.json` (ledger, only shrinks): 35 found by the audit, 6 left.
  - `tasks/parity/fixtures/ui.json`: notice times, dialog sizes, task menu order, details rows, date panel times,
    date tones, 24-hour clock, estimate labels (1h 30m). Web `src/ui-spec.ts` + `ui-spec.test.ts`; Mac `TasksKit/UiSpec.swift` +
    `UiSpecTests`. The Mac's notice timer, details dialog size, row and date panel colours and time presets read it.
  - How to work with it: `tasks/parity/README.md`; self-test `check_ui_test.py`.
- Web caught up with the Mac (first batch): task menu (captions, date strip order with No date, Open details,
  deadline with its value or Add deadline…, Go to project after Copy link), list header (Display menu with Show
  completed tasks and Sort by; subtitle with the open task count), row dates in their tone with 24-hour times, labels
  on the metadata line, red Overdue headings, sidebar project dots, the delete confirmation's wording, Labels &
  filters with Filters first and counts. Browser specs updated for the new names.
- Second batch, task details: the header shows where the task sits (project dot › section, · New task, ↰ parent for
  a step or subtask, Back) with More (Duplicate, Copy link to task, Delete); the side column in the Mac order with
  Start ahead only under a deadline and Priority as P1–P4 flag chips; Planning as one folding group of rows (Stage,
  Context, Status, Goal, Effort, Execution, Routine) under a summary line, folding remembered; Steps and Subtasks with
  "1 of 3" and a bar, estimates only where set; Depends on with Nothing and Add on its line, Dependents only when
  there are any (the Mac lists them too now); a new task in the same two-column dialog. The kit gained a plain
  `Select` and a plain, coloured `Segmented` (packages/ui-kit). `TaskDialog.test.tsx` checks the side column and
  planning rows against `fixtures/ui.json`.
- Third batch, the date panel: time and repeat are open under the month as on the Mac. Time has the shared times
  (`fixtures/ui.json` datePanel.times) and Other (the time field and zone), the chosen time on its heading line and
  Clear time; Repeat has its frequency on the heading line and the details indented (Day N, full month names, Count
  from completion as a switch); both are off until there is a date. The date field shows the repeat rule after the
  date and reads Add date / Add deadline when empty (new element `date.panel/field`).
- The delete confirmation is the kit's glass confirm card (no title bar or close button), as on the Mac.
- Fourth batch, Mail: a row is the envelope (or check) tile, title, brief and the received time, which both clients
  write by one rule (`fixtures/ui.json` mailReceived: today 24-hour time, this year the day, older day and year; web
  `mailReceivedLabel`, Mac `UiSpec.mailReceived`). On hover quick Create task and Delete take the time's place. An
  opened mail is a card: summary, Make it a task with one button per category, Delete.
- GTD: the metric strip is one paper card in both clients, its figures drawn from one shared list per view
  (`fixtures/ui.json` gtdMetrics; web `GTD_METRICS`, Mac `UiSpec.gtdMetrics`): Planned tasks and Planned steps as
  n of m with a bar when anything was planned (a dash without plan history), completions, Routines; Time shows
  Recorded, Routines, Work, Personal.
- Goals: the year sits beside the title; key results are cards with a ring (an outcome's milestones, else its kind's
  icon) instead of a select; Edit key result is beside the result's title and in Manage goals; supporting tasks show
  their count and their Review lane stage (Committed, This week) as on the Mac.
- Browser specs for the second batch: the whole suite (176) was run locally against the built app; the assertions
  that described the old details (child counts `0/0`, Priority select, Start ahead always shown, Dependents always
  shown, compact quick add, Routine beside Execution) now describe the new ones. Two more failures came from PR 706
  (Stage off while Quick; no Deadline in step details); their fix is the same commit on both branches. Web Execution
  chips keep the kit's 24px height (the Mac draws them small), recorded as one-sided in `ui_lock.json`.

## To do

- Merge after PR 706 (same area; this branch is based on it). Then the Mac release through the Tasks Mac workflow.
- Later batches, each lowering `ui_todo_baseline.json`: Plan and Focus, the small timer (plan, focus).

## Checks before merge

- Browser specs run locally without Bazel: `cd tasks/web && npx vite build && npx playwright test <spec> --trace off`
  (port 8798 free). One shared server serves the whole run, so tasks pile up in the Inbox; `task-touch.spec.ts` then
  misses its rows below the fold. Run it alone (CI gives each group its own server).

- `python3 tasks/parity/check_ui.py`, `python3 tasks/parity/check_ui_test.py`, `python3 tasks/parity/check_features.py --root .`
- Web unit tests (vitest) and the browser specs in CI; Mac TasksKitTests (UiSpecTests) on the macOS runner.
