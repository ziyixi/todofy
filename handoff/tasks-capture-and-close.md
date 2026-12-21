# Tasks: adding and closing tasks without losing anything

Branch: claude/project-thread-9f53q7
Status: in-progress
Updated: 2026-12-21

First of four changes from a usability review of Tasks (the owner asked for all of them on 2026-12-21). Web and Mac
change together (rules TASKS-PARITY and TASKS-UI-PARITY).

## Done

- Closing task details any way but Discard changes saves them first, in one write with Undo; a new task's form is kept in
  memory for the next Add task (`tasks/web/src/useTaskSave.ts`, `useTaskOpening.ts`; Mac `TaskEditing.swift`,
  `TaskOpening.swift`).
- Enter in the name saves and keeps the dialog for the next task.
- Add task fills in the page's project, label or day; each section of a project has its own Add task and Edit beside its
  heading; the notice says where the task went and opens it.
- Shared cases: `tasks/parity/fixtures/task-capture.json`. Behaviour: `tasks/docs/design.md`.

## Next

1. Reschedule all overdue tasks at once; Undo that survives a page change, also for Plan, Focus and a single delete.
2. A task or step straight into today's Focus queue; say when a typed time is not kept.
3. Search by words, project and label; order of new projects and sections and dragging them; lists that keep their last
   rows while they refresh; small fixes.

## After release

- Web: add a task on a label page and in a section, close a changed task with Escape, and Undo it.
- Mac: the same in the next release.
