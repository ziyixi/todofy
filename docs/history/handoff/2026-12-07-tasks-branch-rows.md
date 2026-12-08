# Tasks main-list branches: steps, compact rows, inline add

Branch: claude/project-thread-4ajsj3
Status: merged
Archived: 2026-12-07

## Done

- Deleting a subtask from its row menu in an expanded main-list branch now removes it from the branch at once and
  re-reads the view, so the parent's `n/m` count follows (before, the deleted row stayed until a reload).
- An expanded branch lists its Steps after its Subtasks as compact one-line rows (completion, date, estimate, hover
  delete with inline confirmation) instead of "No subtasks." for a task whose children are all Steps.
- Nested rows are compact and drop the description and project column; a branch ends with an inline Add subtask
  composer (Subtask or Step with an estimate).

## Evidence

- Local: tasks web `tsc`, eslint and vitest (28 files); Playwright against the synthetic local Worker:
  task-tree (new branch delete/add test), task-row-drag, task-menus, tasks, request-counts, view-refresh,
  refinement, task-delete-keyboard. Full Bazel suites left to CI.
