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
    web does not draw yet are todos in `ui_todo_baseline.json` (ledger, only shrinks): 35 found by the audit, 0 left.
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
- Focus: a session card above the day as on the Mac (ring with the clock, In focus / Paused, the step's task and
  "step i of n", Pause or Resume, Done, Stop; before a session the day's first step with Start, which then leaves that
  step's card). The session's bar is the Mac's glass pill (ring, the step over its status and task, the clock counting
  up, an accent Pause, Stop, Complete, Open Focus) and now shows behind every page, not only for the away question:
  the host reads the timer once on load and on return whatever Pause when away says, and the page keeps room for the
  bar (phone: above the tab bar and the add button). The web keeps the bar on Focus too, for its mini timer window
  toggle (recorded as one-sided). The ring and the once-a-second tick live in `StatusMarks.tsx`.
- Plan: the bets are one paper card, Work bet and Personal bet side by side (one above the other where the card is
  under 560px), each with its area's commitment meter ("1 of 5", a bar per slot, red past the limit; limits 5 and 3
  in `COMMIT_LIMITS`) and Link a goal. The toolbar is one row: Review or Week, the area pills (Review), the drag hint
  and Weekly review. Outcome cards are the Mac's: an area bar, the title (one or two lines), then its steps (No steps
  yet, Area not set without an area; "N steps", with "· M planned" once any are planned) and, without a status, the
  deadline; the priority flag and Parked's untouched days are gone (Weekly review still says how long a task sat);
  grip and complete show on hover or keyboard focus. Week puts Committed (a list of rows with area dots, its count,
  runway line and filters) in a 260px column beside the chosen outcome's Next steps.
- Browser specs for the second batch: the whole suite (176) was run locally against the built app; the assertions
  that described the old details (child counts `0/0`, Priority select, Start ahead always shown, Dependents always
  shown, compact quick add, Routine beside Execution) now describe the new ones. Two more failures came from PR 706
  (Stage off while Quick; no Deadline in step details); their fix is the same commit on both branches. Web Execution
  chips keep the kit's 24px height (the Mac draws them small), recorded as one-sided in `ui_lock.json`.

## To do

- Merge once `CI gate` is green, then the Mac release through the Tasks Mac workflow (UiSpec changes ship to the Mac).

## Checks before merge

- Browser specs run locally without Bazel: `cd tasks/web && npx vite build && npx playwright test <spec> --trace off`
  (port 8798 free). Where the container's Chromium is older than Playwright's, point a local, uncommitted config at it
  (`launchOptions.executablePath`). One shared server serves the whole run, so tasks pile up in the Inbox; `task-touch.spec.ts` then
  misses its rows below the fold. Run it alone (CI gives each group its own server).

- `python3 tasks/parity/check_ui.py`, `python3 tasks/parity/check_ui_test.py`, `python3 tasks/parity/check_features.py --root .`
- Web unit tests (vitest) and the browser specs in CI; Mac TasksKitTests (UiSpecTests) on the macOS runner.
