# Tasks: adding, closing and rescheduling tasks without losing anything

Branch: claude/project-thread-9f53q7
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

First two of four parts of a usability review of Tasks (the owner asked for all of them on 2026-12-21). Web and Mac
change together (rules TASKS-PARITY and TASKS-UI-PARITY).

## Done

- Closing task details any way but Discard changes saves them first, in one write with Undo; a new task's form is kept in
  memory for the next Add task (`tasks/web/src/useTaskSave.ts`, `useTaskOpening.ts`; Mac `TaskEditing.swift`,
  `TaskOpening.swift`).
- Enter in the name saves and keeps the dialog for the next task.
- Add task fills in the page's project, label or day; each section of a project has its own Add task and Edit beside its
  heading; the notice says where the task went and opens it.
- An overdue heading has Reschedule: one date for all of its open tasks, with one Undo.
- A notice with Undo stays when the page changes; completions in Plan, Focus and the Mac's menu bar offer Undo.
- A task or step with nothing under it is deleted at once, with Undo; the question stays where more would go.
- On the web a row's menu stays whole on screen in a short window (it was cut off below the lower rows).
- Shared cases: `tasks/parity/fixtures/task-capture.json`. Behaviour: `tasks/docs/design.md`.

## Next, on the same branch name after this merge

1. A task or step straight into today's Focus queue; say when a typed time is not kept.
2. Search by words, project and label; order of new projects and sections and dragging them; lists that keep their last
   rows while they refresh; small fixes.

## After release

- Web: add a task on a label page and in a section, close a changed task with Escape, reschedule an overdue group, and
  Undo each.
- Mac: the same in the next release.
