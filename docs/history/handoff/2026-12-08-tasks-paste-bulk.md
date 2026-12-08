# Tasks: paste several lines as tasks, bulk Deadline and Duplicate, drag a selection

Branch: claude/project-thread-4ajsj3
Status: merged
Archived: 2026-12-08

## Done

- Owner 2026-12-08: build the comparison's remaining recommendations, no smart parsing, no list shortcuts.
- `pasted-tasks.ts`: two or more pasted lines in a new task's name offer "Add N tasks" or "Paste as one"
  (`PASTE_MAX` 50; strips `-`/`*`/`•`/`1.` markers and `[ ]` boxes; nothing else is parsed).
  `useTaskActions.addTasks` creates them in order, each under its line's request ID, then offers Undo.
- Selection bar: Deadline (keeps the selection) and Duplicate (topmost selected ancestor only). A batch duplicate
  reads each source first, since a copy renumbers the siblings after it; its Undo deletes the copy at its current
  etag. The bar now stays busy until the list refresh after a batch, so a kept selection never writes a stale etag.
- Dropping one of several selected rows on the sidebar applies the drop to the whole selection (Today, label,
  project, Inbox); the drag preview shows the count.

## Evidence

- Local: web tsc, eslint, all unit tests (new: bulk deadline/duplicate and their Undo, selection drop, pasted
  lines with a failure part way) and Playwright `task-paste-bulk` (new), `task-bulk`, `tasks`,
  `task-editor-save`, `task-undo`, `category-drag`, `task-row-drag`, `task-quick-edit` with synthetic tasks.
  Branch CI is the acceptance gate.

## After release

- In the live app: paste a short list into Add task and press "Add N tasks".
