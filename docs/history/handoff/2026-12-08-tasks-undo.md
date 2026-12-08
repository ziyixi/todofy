# Tasks: Undo in the list, and remembered expanded branches

Branch: claude/project-thread-4ajsj3
Status: merged
Archived: 2026-12-08

## Done

- Owner 2026-12-08: Undo yes; no smart title parsing and no list keyboard shortcuts.
- `UndeleteTask` (`POST /api/tasks/v1/{name=tasks/*}:undelete`): DeleteTask already soft-deletes the subtree, its
  Focus queue rows and dependencies with one `deleted_at`; Undelete clears exactly that stamp, one hierarchy level
  per statement so the reference triggers see live parents. A replay answers the task as it is now. `commit` gained
  `deleted` to guard a deleted row's revision. `ListTasksRequest` suppresses AIP-132 `show_deleted` (no browsing of
  deleted tasks).
- `useTaskActions`: completion, row-menu edits, drags, detach, deletion and every batch action offer Undo on their
  notice for ten seconds (`UNDO_MS`); a deadline's undo brings back its start-ahead days.
- `expanded-tasks.ts`: an opened branch stays open across views and reloads (newest 100 ids in localStorage).

## Evidence

- Local: proto lint, format and api-linter; worker tsc, eslint, unit tests and the workerd suite (new undelete
  test: subtree, queue row, dependency, earlier-deleted child stays deleted, orphan refused, replay, live refused);
  web tsc, eslint, all unit tests and Playwright `task-undo`, `task-tree`, `task-delete-keyboard`, `task-bulk`,
  `task-menus`, `tasks`, `request-counts`, `view-refresh`, `task-row-drag` with synthetic tasks. Branch CI is the
  acceptance gate.

## After release

- In the live app: complete a task and press Undo in the notice.
