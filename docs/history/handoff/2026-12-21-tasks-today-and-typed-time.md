# Tasks: work into today's Focus in one click, and a typed time that is not kept

Branch: claude/project-thread-9f53q7
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

Third of four parts of a usability review of Tasks; the first two are in `2026-12-21-tasks-capture-and-close.md`. Web and
Mac change together (rules TASKS-PARITY and TASKS-UI-PARITY), and the look of Tasks stays as it is.

## Done

- Do today in Focus in a row's menu, and Plan for today beside an open step, put the work into today's queue with one
  Undo (`tasks/web/src/task-today.ts`; Mac `TodayPlan.swift`). No date changes.
- While today's queue is empty, Focus lists the open tasks due today, each with Do today
  (`packages/planning-ui/src/FocusDue.tsx`; Mac `FocusPage.swift`).
- A time typed for a task that keeps none: the date panel says so and offers to make the task Standalone and keep it
  (`tasks/web/src/task-date-actions.ts`, `useTypedTime.ts`; Mac `TypedTime.swift`, `DatePanel.swift`). A Standalone or
  Quick task now keeps a time typed from its row's menu, which was dropped before.
- The Mac's quick edit shows a kept time beside the date, as the web's does, and a date typed there without a time
  clears it.
- Shared cases: `tasks/parity/fixtures/today.json`, `typed-time.json`. Behaviour: `tasks/docs/design.md`.

## Next, on the same branch name after this merge

Search by words, project and label; order of new projects and sections and dragging them; lists that keep their last
rows while they refresh; small fixes.

## After release

- Web: Do today in Focus on a task with steps and on one without, then Undo; type "tomorrow at 3pm" in a row's date menu
  and in task details.
- Mac: the same in the next release.
