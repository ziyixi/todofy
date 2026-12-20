Branch: feat/tasks-parked-and-unplan
Status: merged
Updated: 2026-12-19
Archived: 2026-12-19
Area: tasks

## Done

- Added `Parked` to the Stage selector (`Not planned`, `Parked`, `Quarter`, `Month`, `Week`, `Committed`) and folded Planning summary in both Tasks Web (`tasks/web/src/components/TaskPlanningFields.tsx`, `tasks/web/src/task-planning.ts`, `tasks/web/src/useTaskPlanning.ts`) and Tasks Mac (`tasks/mac/Sources/TasksKit/Vocabulary.swift`, `tasks/mac/Sources/TasksApp/Views/TaskEditor.swift`), backed by a shared parity fixture in `tasks/parity/fixtures/execution.json`.
  - Parked tasks now display `Parked` instead of `Not planned`.
  - Selecting `Parked` sets `parked` and clears `stage` and `active`; selecting `Not planned` clears both `stage` and `parked`; selecting a stage clears `parked` and `waiting`.
- Added a hover/focus `Remove from Plan` (`×`) action beside Complete on manually planned or parked cards in Plan → Review on both Web (`packages/planning-ui/src/ReviewBoard.tsx`, `packages/planning-ui/src/review-board.css`, `packages/planning-ui/src/i18n.ts`) and Mac (`tasks/mac/Sources/TasksApp/Planning/PlanPage.swift`).
- Updated `tasks/web/src/components/GoalPicker.tsx` so unlinked bet goal triggers include the visible placeholder in `aria-label` (`${label}: ${placeholder}`), satisfying WCAG 2.5.3 `label-content-name-mismatch` in `//tasks/web:ui_check`.
- Updated `tasks/parity/ui_lock.json`, `packages/planning-ui/docs/interface.md`, unit tests, parity tests, and browser tests.

## Verification

- Local Bazel: `//packages/planning-ui/...`, `//tasks/parity/...`, `//tasks/web:lint`, `//tasks/web:ui_check`, `//tasks/web/src:*` affected unit tests, `//tasks/web/test:browser_*` suites, and `//tools/handoff:all`.
- Local Xcode: `./tasks/mac/scripts/build.sh --test` (Tasks.app build + `TasksKitTests` & `TasksViewTests`).
